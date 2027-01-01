import nodemailer from 'nodemailer';
import fs from 'fs';
import path from 'path';

/**
 * Экранирование пользовательских данных в HTML-письмах. Без него имя из публичной формы
 * (/auth/send-verification-email, /feedback), название робота или шаблона из маркетплейса
 * вставлялись в письмо платформы как HTML — готовый фишинг со ссылками от имени BOTIK.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeSafeHttpUrl(rawUrl?: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    return '';
  }
  return '';
}


export interface EmailSendResult {
  success: boolean;
  messageId?: string;
  simulated?: boolean;
  rateLimited?: boolean;
  error?: string;
  rawError?: string;
  configUsed?: {
    host: string;
    port: number;
    secure: boolean;
    from: string;
  };
}

const MAX_FEEDBACK_BACKUP_RECORDS = 1000;

class EmailService {
  private transporter: ReturnType<typeof nodemailer.createTransport> | null = null;
  private lastConfigSignature = '';
  // Global sliding-window timestamps for public-triggered outbound emails (protects SMTP IP reputation)
  private publicEmailTimestamps: number[] = [];

  /**
   * Checks and consumes global public SMTP quota (per-minute and per-hour).
   * Prevents distributed botnets from using registration/reset/feedback forms for SMTP bombing.
   */
  public consumePublicSmtpQuota(now: number = Date.now()): { allowed: boolean; reason?: string } {
    const maxPerMin = Math.max(1, parseInt(process.env.SMTP_PUBLIC_MAX_PER_MIN || '20', 10) || 20);
    const maxPerHour = Math.max(maxPerMin, parseInt(process.env.SMTP_PUBLIC_MAX_PER_HOUR || '200', 10) || 200);

    const hourCutoff = now - 3_600_000;
    const minCutoff = now - 60_000;

    // Prune entries older than 1 hour
    let firstValidIdx = 0;
    while (firstValidIdx < this.publicEmailTimestamps.length && this.publicEmailTimestamps[firstValidIdx] < hourCutoff) {
      firstValidIdx += 1;
    }
    if (firstValidIdx > 0) {
      this.publicEmailTimestamps.splice(0, firstValidIdx);
    }

    if (this.publicEmailTimestamps.length >= maxPerHour) {
      return {
        allowed: false,
        reason: 'Почтовый шлюз временно ограничен из-за высокой нагрузки. Повторите попытку позже.',
      };
    }

    let lastMinuteCount = 0;
    for (let i = this.publicEmailTimestamps.length - 1; i >= 0; i -= 1) {
      if (this.publicEmailTimestamps[i] >= minCutoff) {
        lastMinuteCount += 1;
      } else {
        break;
      }
    }

    if (lastMinuteCount >= maxPerMin) {
      return {
        allowed: false,
        reason: 'Слишком много исходящих писем за последнюю минуту. Подождите минуту и повторите попытку.',
      };
    }

    this.publicEmailTimestamps.push(now);
    return { allowed: true };
  }

  public _resetPublicSmtpRateLimitForTesting(): void {
    this.publicEmailTimestamps = [];
  }

  /**
   * Retrieves active SMTP configuration from environment variables dynamically.
   */
  public getConfig() {
    const host = process.env.SMTP_HOST || '127.0.0.1';
    const port = parseInt(process.env.SMTP_PORT || '25', 10);
    const secure = process.env.SMTP_SECURE === 'true' || port === 465;
    const user = process.env.SMTP_USER || '';
    const pass = process.env.SMTP_PASS || '';
    
    // Default from address: if user is provided, use user, otherwise noreply@domain
    let defaultFrom = 'BOTIK Platform <noreply@botik.online>';
    if (user && user.includes('@')) {
      defaultFrom = `BOTIK Platform <${user}>`;
    }
    const from = process.env.SMTP_FROM || defaultFrom;
    const ignoreTls = (process.env.SMTP_IGNORE_TLS || '').trim().toLowerCase() === 'true';

    return {
      host,
      port,
      secure,
      user,
      pass,
      from,
      ignoreTls,
    };
  }

  private getTransporter(): ReturnType<typeof nodemailer.createTransport> {
    const cfg = this.getConfig();
    const signature = `${cfg.host}:${cfg.port}:${cfg.secure}:${cfg.user}:${cfg.from}:${cfg.ignoreTls}`;

    if (!this.transporter || this.lastConfigSignature !== signature) {
      const transportOptions: any = {
        host: cfg.host,
        port: cfg.port,
        secure: cfg.secure,
        connectionTimeout: 3000,
        greetingTimeout: 3000,
        socketTimeout: 5000,
      };

      if (cfg.user && cfg.pass) {
        transportOptions.auth = {
          user: cfg.user,
          pass: cfg.pass,
        };
      }

      transportOptions.tls = {
        rejectUnauthorized: !cfg.ignoreTls,
      };

      this.transporter = nodemailer.createTransport(transportOptions);
      this.lastConfigSignature = signature;
      console.log(`[EmailService] Configured SMTP transporter for ${cfg.host}:${cfg.port} (secure=${cfg.secure}, auth=${Boolean(cfg.user)})`);
    }

    return this.transporter;
  }

  /**
   * Verify SMTP connection status
   */
  public async verifyConnection(): Promise<{ success: boolean; error?: string; config: ReturnType<EmailService['getConfig']> }> {
    const config = this.getConfig();
    try {
      const transporter = this.getTransporter();
      await transporter.verify();
      return { success: true, config };
    } catch (err: any) {
      return {
        success: false,
        error: this.diagnoseError(err.message || String(err), config),
        config,
      };
    }
  }

  /**
   * Send 6-digit confirmation code for new user registration via Exim / SMTP
   */
  public async sendVerificationCode(to: string, code: string, name?: string): Promise<EmailSendResult> {
    const cleanTo = to.trim().toLowerCase();
    const recipientName = String(name || '').trim().slice(0, 80) || 'Трейдер';

    const subject = `Код подтверждения регистрации в BOTIK: ${code}`;
    const htmlContent = `
<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Подтверждение регистрации BOTIK</title>
  <style>
    body { margin: 0; padding: 0; background-color: #0b1329; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f8fafc; }
    .container { max-width: 560px; margin: 30px auto; background-color: #111e3b; border-radius: 16px; border: 1px solid #1e3a6a; overflow: hidden; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
    .header { padding: 32px 24px 20px; text-align: center; background: linear-gradient(180deg, rgba(6,182,212,0.15) 0%, rgba(17,30,59,0) 100%); }
    .logo-text { font-size: 28px; font-weight: 900; letter-spacing: 2px; color: #38bdf8; text-transform: uppercase; margin: 0; }
    .subtitle { font-size: 13px; color: #94a3b8; margin-top: 6px; }
    .content { padding: 24px 32px 36px; }
    .greeting { font-size: 18px; font-weight: 600; color: #ffffff; margin-bottom: 16px; }
    .text { font-size: 15px; line-height: 1.6; color: #cbd5e1; margin-bottom: 24px; }
    .code-card { background-color: #070d1f; border: 1px solid #0284c7; border-radius: 12px; padding: 20px; text-align: center; margin: 24px 0; }
    .code-label { font-size: 12px; text-transform: uppercase; letter-spacing: 1px; color: #38bdf8; margin-bottom: 8px; font-weight: 600; }
    .code-value { font-size: 36px; font-weight: 800; letter-spacing: 8px; color: #00f0ff; font-family: monospace; }
    .expiry-note { font-size: 13px; color: #94a3b8; text-align: center; margin-top: 12px; }
    .footer { padding: 20px 32px; background-color: #0a1122; border-top: 1px solid #1e293b; text-align: center; font-size: 12px; color: #64748b; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div style="text-align: center; margin-bottom: 8px;">
        <img src="cid:botiklogo" alt="BOTIK" height="32" style="height: 32px; width: auto; max-width: 170px; display: inline-block; border: 0;" />
      </div>
      <div class="subtitle">Интеллектуальная торговая платформа и роботы БКС</div>
    </div>
    <div class="content">
      <div class="greeting">Здравствуйте, ${escapeHtml(recipientName)}!</div>
      <p class="text">
        Благодарим за интерес к платформе BOTIK. Для завершения регистрации и активации вашего личного кабинета, пожалуйста, введите следующий код подтверждения:
      </p>
      <div class="code-card">
        <div class="code-label">Ваш одноразовый код</div>
        <div class="code-value">${code}</div>
        <div class="expiry-note">⏱ Код действителен в течение 15 минут</div>
      </div>
      <p class="text" style="font-size: 13px; color: #94a3b8;">
        Если вы не запрашивали регистрацию на сайте BOTIK, просто проигнорируйте это письмо.
      </p>
    </div>
    <div class="footer">
      Письмо отправлено автоматически сервером платформы BOTIK.<br>
      Пожалуйста, не отвечайте на это письмо.
    </div>
  </div>
</body>
</html>
`;

    const textContent = `Здравствуйте, ${recipientName}!\n\nВаш код подтверждения для регистрации в BOTIK: ${code}\nКод действителен 15 минут.\n\nКоманда BOTIK`;

    const quota = this.consumePublicSmtpQuota();
    if (!quota.allowed) {
      console.warn(`[EmailService/SMTP] Global public SMTP quota exceeded while sending verification code to ${cleanTo}`);
      return {
        success: false,
        simulated: true,
        rateLimited: true,
        error: quota.reason,
      };
    }

    return this.sendMail({
      to: cleanTo,
      subject,
      text: textContent,
      html: htmlContent,
    });
  }

  /**
   * Send 6-digit confirmation code for password reset via Exim / SMTP
   */
  public async sendPasswordResetCode(to: string, code: string): Promise<EmailSendResult> {
    const cleanTo = to.trim().toLowerCase();
    const subject = `Код для сброса пароля BOTIK: ${code}`;
    const htmlContent = `
<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <style>
    body { margin: 0; padding: 0; background-color: #0b1329; font-family: sans-serif; color: #f8fafc; }
    .container { max-width: 520px; margin: 30px auto; background-color: #111e3b; border-radius: 16px; border: 1px solid #1e3a6a; padding: 32px; }
    .logo { font-size: 24px; font-weight: 800; color: #38bdf8; text-align: center; margin-bottom: 20px; }
    .code { font-size: 32px; font-weight: 800; letter-spacing: 6px; color: #00f0ff; background: #070d1f; padding: 16px; border-radius: 8px; text-align: center; margin: 20px 0; border: 1px solid #0369a1; }
  </style>
</head>
<body>
  <div class="container">
    <div style="text-align: center; margin-bottom: 20px;">
      <img src="cid:botiklogo" alt="BOTIK" height="28" style="height: 28px; width: auto; max-width: 160px; display: inline-block; border: 0;" />
    </div>
    <p>Был получен запрос на восстановление пароля для вашей учетной записи.</p>
    <div class="code">${code}</div>
    <p style="font-size: 13px; color: #94a3b8;">Код действителен 10 минут. Если вы не отправляли данный запрос, проигнорируйте письмо.</p>
  </div>
</body>
</html>
`;

    const textContent = `Ваш код для сброса пароля BOTIK: ${code}\nКод действителен 10 минут.`;

    const quota = this.consumePublicSmtpQuota();
    if (!quota.allowed) {
      console.warn(`[EmailService/SMTP] Global public SMTP quota exceeded while sending password reset code to ${cleanTo}`);
      return {
        success: false,
        simulated: true,
        rateLimited: true,
        error: quota.reason,
      };
    }

    return this.sendMail({
      to: cleanTo,
      subject,
      text: textContent,
      html: htmlContent,
    });
  }

  /**
   * Send 6-digit 2FA confirmation code for login, 2FA setup/disable, or broker token changes
   */
  public async sendTwoFactorCode(
    to: string,
    code: string,
    purpose: 'login' | 'setup' | 'broker_token' | 'disable_2fa' | 'regenerate_recovery',
    name?: string
  ): Promise<EmailSendResult> {
    const cleanTo = to.trim().toLowerCase();
    const recipientName = String(name || '').trim().slice(0, 80) || 'Трейдер';

    const metaMap: Record<typeof purpose, { subject: string; title: string; body: string }> = {
      login: {
        subject: `Код входа (2FA) в BOTIK: ${code}`,
        title: 'Подтверждение входа в аккаунт',
        body: 'Для завершения входа в личный кабинет BOTIK введите следующий одноразовый код двухфакторной аутентификации:',
      },
      setup: {
        subject: `Код подключения 2FA в BOTIK: ${code}`,
        title: 'Подключение двухфакторной аутентификации',
        body: 'Чтобы активировать двухфакторную аутентификацию (Email OTP) для вашего аккаунта BOTIK, введите код подтверждения:',
      },
      broker_token: {
        subject: `Подтверждение изменения API-токена брокера: ${code}`,
        title: 'Подтверждение операции с ключами брокера',
        body: 'Получен запрос на добавление, изменение или удаление API-ключа брокера в вашем аккаунте BOTIK. Введите код для подтверждения операции:',
      },
      disable_2fa: {
        subject: `Код отключения 2FA в BOTIK: ${code}`,
        title: 'Отключение двухфакторной аутентификации',
        body: 'Получен запрос на отключение 2FA для вашего аккаунта BOTIK. Если это вы, введите код подтверждения:',
      },
      regenerate_recovery: {
        subject: `Код обновления резервных кодов BOTIK: ${code}`,
        title: 'Обновление резервных кодов 2FA',
        body: 'Чтобы выпустить новый набор одноразовых резервных кодов 2FA, введите код подтверждения:',
      },
    };

    const meta = metaMap[purpose] || metaMap.login;
    const htmlContent = `
<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(meta.title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#0b1329;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#f8fafc;">
  <div style="max-width:540px;margin:30px auto;background-color:#111e3b;border-radius:16px;border:1px solid #1e3a6a;overflow:hidden;box-shadow:0 10px 25px rgba(0,0,0,0.45);">
    <div style="padding:26px 28px 18px;text-align:center;background:linear-gradient(180deg,rgba(6,182,212,0.16) 0%,rgba(17,30,59,0) 100%);border-bottom:1px solid #1e3a6a;">
      <div style="margin-bottom:8px;">
        <img src="cid:botiklogo" alt="BOTIK" height="28" style="height:28px;width:auto;max-width:160px;display:inline-block;border:0;" />
      </div>
      <div style="font-size:12px;font-weight:700;letter-spacing:1px;color:#38bdf8;text-transform:uppercase;">Двухфакторная защита (2FA)</div>
    </div>
    <div style="padding:26px 32px 32px;">
      <div style="font-size:17px;font-weight:700;color:#ffffff;margin-bottom:12px;">Здравствуйте, ${escapeHtml(recipientName)}!</div>
      <p style="font-size:14px;line-height:1.6;color:#cbd5e1;margin:0 0 20px;">${escapeHtml(meta.body)}</p>
      <div style="background-color:#070d1f;border:1px solid #0284c7;border-radius:12px;padding:18px;text-align:center;margin:20px 0;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:1px;color:#38bdf8;margin-bottom:8px;font-weight:600;">Одноразовый код 2FA</div>
        <div style="font-size:34px;font-weight:800;letter-spacing:8px;color:#00f0ff;font-family:monospace;">${escapeHtml(code)}</div>
        <div style="font-size:12px;color:#94a3b8;margin-top:10px;">Код действителен 5 минут</div>
      </div>
      <p style="font-size:12px;line-height:1.5;color:#94a3b8;margin:0;">
        Никому не сообщайте этот код. Если вы не инициировали это действие, немедленно смените пароль и завершите все активные сессии в личном кабинете BOTIK.
      </p>
    </div>
    <div style="padding:16px 28px;background-color:#0a1122;border-top:1px solid #1e293b;text-align:center;font-size:11px;color:#64748b;">
      Автоматическое уведомление безопасности • BOTIK Platform
    </div>
  </div>
</body>
</html>`;

    const textContent = `Здравствуйте, ${recipientName}!\n\n${meta.title}\nВаш одноразовый код 2FA: ${code}\nКод действителен 5 минут.\n\nЕсли вы не запрашивали этот код, немедленно смените пароль в BOTIK.`;

    const quota = this.consumePublicSmtpQuota();
    if (!quota.allowed) {
      return {
        success: false,
        simulated: true,
        rateLimited: true,
        error: quota.reason,
      };
    }

    return this.sendMail({
      to: cleanTo,
      subject: meta.subject,
      text: textContent,
      html: htmlContent,
    });
  }

  /**
   * Send security notification when 2FA is enabled, disabled, or reset
   */
  public async sendTwoFactorSecurityNotice(
    to: string,
    event: 'enabled' | 'disabled' | 'reset_by_admin',
    methodLabel?: string,
    name?: string
  ): Promise<EmailSendResult> {
    const cleanTo = to.trim().toLowerCase();
    const recipientName = String(name || '').trim().slice(0, 80) || 'Трейдер';

    const title =
      event === 'enabled'
        ? 'Двухфакторная аутентификация (2FA) включена'
        : event === 'disabled'
        ? 'Двухфакторная аутентификация (2FA) отключена'
        : '2FA сброшена администратором платформы';

    const detailsText =
      event === 'enabled'
        ? `Для вашего аккаунта BOTIK активирована двухфакторная аутентификация (${methodLabel || '2FA'}). Теперь вход по паролю и изменение брокерских API-токенов защищены дополнительным кодом.`
        : event === 'disabled'
        ? 'Двухфакторная аутентификация для вашего аккаунта BOTIK была отключена. Если вы не выполняли это действие, немедленно смените пароль и обратитесь в поддержку.'
        : 'Администратор платформы сбросил настройки двухфакторной аутентификации для вашего аккаунта по запросу восстановления доступа.';

    return this.sendTradingAlertEmail({
      to: cleanTo,
      recipientName,
      title,
      message: detailsText,
      severity: event === 'enabled' ? 'success' : 'warn',
    });
  }

  /**
   * Send user support/feedback message to info@ralys.ru with direct Reply-To to the user
   */
  public async sendFeedbackEmail(params: {
    userEmail: string;
    userName?: string;
    category?: string;
    subject?: string;
    message: string;
    systemDiagnostics?: any;
  }): Promise<EmailSendResult> {
    const cleanUserEmail = params.userEmail.trim().toLowerCase();
    const senderNameRaw = String(params.userName || '').trim().slice(0, 120) || 'Пользователь BOTIK';
    const categoryRaw = String(params.category || '').trim().slice(0, 120) || 'Общий вопрос / Помощь';
    const subRaw = String(params.subject || '').trim().slice(0, 200) || 'Обращение в службу поддержки';
    const senderName = escapeHtml(senderNameRaw);
    const category = escapeHtml(categoryRaw);
    const sub = escapeHtml(subRaw);
    const targetEmail = process.env.FEEDBACK_EMAIL || 'info@ralys.ru';

    const emailSubject = `[BOTIK Помощь] ${categoryRaw}: ${subRaw}`.replace(/[\r\n]+/g, ' ');

    // Format safe diagnostics block (without secrets)
    let diagHtml = '';
    let diagText = '';
    if (params.systemDiagnostics) {
      const diagJson = JSON.stringify(params.systemDiagnostics, null, 2).slice(0, 20000);
      diagHtml = `
      <div style="margin-top: 24px; padding: 16px; background-color: #070d1f; border-radius: 8px; border: 1px solid #1e3a6a; font-family: monospace; font-size: 12px; color: #94a3b8; white-space: pre-wrap; word-break: break-all;">
        <strong style="color: #38bdf8;">Диагностическая информация клиента:</strong><br>${escapeHtml(diagJson)}
      </div>`;
      diagText = `\n\nДиагностическая информация:\n${diagJson}`;
    }

    const htmlContent = `
<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <style>
    body { margin: 0; padding: 0; background-color: #0b1329; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f8fafc; }
    .container { max-width: 600px; margin: 30px auto; background-color: #111e3b; border-radius: 16px; border: 1px solid #1e3a6a; overflow: hidden; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
    .header { padding: 24px 28px; background: linear-gradient(180deg, rgba(6,182,212,0.15) 0%, rgba(17,30,59,0) 100%); border-bottom: 1px solid #1e3a6a; }
    .logo-text { font-size: 22px; font-weight: 900; color: #38bdf8; letter-spacing: 1px; margin: 0; }
    .subtitle { font-size: 13px; color: #94a3b8; margin-top: 4px; }
    .badge { display: inline-block; padding: 4px 10px; background-color: rgba(56, 189, 248, 0.15); border: 1px solid #0284c7; border-radius: 6px; font-size: 12px; color: #38bdf8; font-weight: 600; margin-top: 10px; }
    .content { padding: 28px; }
    .meta-box { background-color: #070d1f; border: 1px solid #1e293b; border-radius: 10px; padding: 16px; margin-bottom: 20px; font-size: 14px; }
    .meta-row { display: flex; margin-bottom: 8px; }
    .meta-label { width: 140px; color: #94a3b8; font-weight: 500; }
    .meta-val { color: #f1f5f9; font-weight: 600; }
    .message-box { background-color: #0d1933; border-left: 4px solid #38bdf8; border-radius: 6px; padding: 18px; font-size: 15px; line-height: 1.6; color: #e2e8f0; white-space: pre-wrap; }
    .footer { padding: 18px 28px; background-color: #0a1122; border-top: 1px solid #1e293b; font-size: 12px; color: #64748b; text-align: center; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <table cellpadding="0" cellspacing="0" border="0" width="100%">
        <tr>
          <td align="left" valign="middle">
            <img src="cid:botiklogo" alt="BOTIK" height="24" style="height: 24px; width: auto; max-width: 140px; display: block; border: 0;" />
          </td>
          <td align="right" valign="middle">
            <span style="font-size: 13px; font-weight: 700; color: #38bdf8; letter-spacing: 1px;">СЛУЖБА ПОДДЕРЖКИ</span>
          </td>
        </tr>
      </table>
      <div class="subtitle" style="margin-top: 6px;">Новое входящее обращение пользователя</div>
      <div class="badge">${category}</div>
    </div>
    <div class="content">
      <div class="meta-box">
        <div style="margin-bottom: 6px;"><span style="color: #94a3b8;">Отправитель:</span> <strong style="color: #fff;">${senderName}</strong></div>
        <div style="margin-bottom: 6px;"><span style="color: #94a3b8;">Email для ответа:</span> <a href="mailto:${escapeHtml(cleanUserEmail)}" style="color: #38bdf8; text-decoration: underline;">${escapeHtml(cleanUserEmail)}</a></div>
        <div style="margin-bottom: 6px;"><span style="color: #94a3b8;">Тема:</span> <strong style="color: #fff;">${sub}</strong></div>
        <div><span style="color: #94a3b8;">Дата:</span> <span style="color: #cbd5e1;">${new Date().toLocaleString('ru-RU')}</span></div>
      </div>

      <div style="font-size: 13px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #38bdf8; margin-bottom: 8px;">Текст сообщения:</div>
      <div class="message-box">${escapeHtml(params.message).replace(/\n/g, '<br>')}</div>

      ${diagHtml}
    </div>
    <div class="footer">
      Для ответа пользователю нажмите <strong>«Ответить» (Reply)</strong> в вашем почтовом клиенте.<br>
      Письмо автоматически уйдет на <strong>${escapeHtml(cleanUserEmail)}</strong>.
    </div>
  </div>
</body>
</html>
`;

    const textContent = `Новое обращение в службу поддержки BOTIK:
Категория: ${category}
Тема: ${sub}
От: ${senderName} (${cleanUserEmail})
Дата: ${new Date().toLocaleString('ru-RU')}

Сообщение:
----------------------------------------
${params.message}
----------------------------------------${diagText}

Для ответа просто ответьте на это письмо (Reply-To настроен на ${cleanUserEmail}).`;

    // Persist a backup copy in state/feedback_messages.json
    try {
      const stateDir = path.join(process.cwd(), 'state');
      if (!fs.existsSync(stateDir)) fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const feedbackPath = path.join(stateDir, 'feedback_messages.json');
      let records: any[] = [];
      if (fs.existsSync(feedbackPath)) {
        try {
          records = JSON.parse(fs.readFileSync(feedbackPath, 'utf-8'));
        } catch (_) {}
      }
      records.push({
        id: `fb_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        userEmail: cleanUserEmail,
        userName: senderName,
        category,
        subject: sub,
        message: params.message,
        createdAt: new Date().toISOString(),
        deliveredTo: targetEmail,
      });
      if (records.length > MAX_FEEDBACK_BACKUP_RECORDS) {
        records = records.slice(records.length - MAX_FEEDBACK_BACKUP_RECORDS);
      }
      fs.writeFileSync(feedbackPath, JSON.stringify(records, null, 2), { encoding: 'utf-8', mode: 0o600 });
      try { fs.chmodSync(feedbackPath, 0o600); } catch (_) {}
    } catch (saveErr) {
      console.warn('[EmailService] Failed to persist feedback backup:', saveErr);
    }

    const quota = this.consumePublicSmtpQuota();
    if (!quota.allowed) {
      console.warn(`[EmailService/SMTP] Global public SMTP quota exceeded for feedback from ${cleanUserEmail}`);
      return {
        success: false,
        simulated: true,
        rateLimited: true,
        error: quota.reason,
      };
    }

    return this.sendMail({
      to: targetEmail,
      subject: emailSubject,
      text: textContent,
      html: htmlContent,
      replyTo: cleanUserEmail,
    });
  }

  /**
   * Send custom broadcast campaign email to individual user
   */
  public async sendBroadcastEmail(params: {
    to: string;
    userName?: string;
    subject: string;
    messageText: string;
    actionUrl?: string;
    actionText?: string;
  }): Promise<EmailSendResult> {
    const cleanTo = params.to.trim().toLowerCase();
    const recipientName = String(params.userName || '').trim().slice(0, 120) || 'Трейдер';
    const subRaw = (String(params.subject || '').trim().slice(0, 200) || 'Уведомление от платформы BOTIK').replace(/[\r\n]+/g, ' ');
    const sub = escapeHtml(subRaw);

    // Format paragraphs into clean HTML (escape HTML BEFORE replacing newlines with <br>)
    const formattedHtmlBody = String(params.messageText || '')
      .split('\n\n')
      .map(p => `<p style="font-size: 15px; line-height: 1.6; color: #cbd5e1; margin-bottom: 16px;">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
      .join('');

    let actionBtnHtml = '';
    const safeActionUrl = sanitizeSafeHttpUrl(params.actionUrl);
    if (safeActionUrl) {
      const btnText = escapeHtml(String(params.actionText || '').trim().slice(0, 100) || 'Перейти в личный кабинет');
      actionBtnHtml = `
      <div style="text-align: center; margin: 30px 0 20px;">
        <a href="${escapeHtml(safeActionUrl)}" style="display: inline-block; background: linear-gradient(135deg, #0284c7 0%, #0369a1 100%); color: #ffffff; text-decoration: none; font-weight: 700; font-size: 15px; padding: 14px 28px; border-radius: 10px; box-shadow: 0 4px 15px rgba(2, 132, 199, 0.4);">
          ${btnText}
        </a>
      </div>`;
    }

    const htmlContent = `
<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${sub}</title>
  <style>
    body { margin: 0; padding: 0; background-color: #0b1329; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f8fafc; }
    .container { max-width: 600px; margin: 30px auto; background-color: #111e3b; border-radius: 16px; border: 1px solid #1e3a6a; overflow: hidden; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
    .header { padding: 32px 28px 24px; text-align: center; background: linear-gradient(180deg, rgba(6,182,212,0.18) 0%, rgba(17,30,59,0) 100%); border-bottom: 1px solid #1e3a6a; }
    .logo-text { font-size: 26px; font-weight: 900; letter-spacing: 2px; color: #38bdf8; text-transform: uppercase; margin: 0; }
    .subtitle { font-size: 13px; color: #94a3b8; margin-top: 6px; }
    .content { padding: 28px 32px 36px; }
    .greeting { font-size: 18px; font-weight: 700; color: #ffffff; margin-bottom: 18px; }
    .footer { padding: 20px 32px; background-color: #0a1122; border-top: 1px solid #1e293b; text-align: center; font-size: 12px; color: #64748b; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div style="text-align: center; margin-bottom: 8px;">
        <img src="cid:botiklogo" alt="BOTIK" height="32" style="height: 32px; width: auto; max-width: 170px; display: inline-block; border: 0;" />
      </div>
      <div class="subtitle">Интеллектуальная торговая платформа и торговые роботы БКС</div>
    </div>
    <div class="content">
      <div class="greeting">Здравствуйте, ${escapeHtml(recipientName)}!</div>
      ${formattedHtmlBody}
      ${actionBtnHtml}
    </div>
    <div class="footer">
      Вы получили это письмо, поскольку зарегистрированы на платформе BOTIK.<br>
      Служба поддержки: <a href="mailto:info@ralys.ru" style="color: #38bdf8; text-decoration: underline;">info@ralys.ru</a>
    </div>
  </div>
</body>
</html>
`;

    const textContent = `Здравствуйте, ${recipientName}!\n\n${params.messageText}\n\n${safeActionUrl ? `Ссылка: ${safeActionUrl}\n\n` : ''}Команда BOTIK (info@ralys.ru)`;

    return this.sendMail({
      to: cleanTo,
      subject: subRaw,
      text: textContent,
      html: htmlContent,
    });
  }

  /**
   * Sends formatted trading and system alert emails to the user
   */
  public async sendTradingAlertEmail(params: {
    to: string;
    recipientName?: string;
    title: string;
    message: string;
    severity?: 'info' | 'success' | 'warn' | 'error';
    botName?: string;
    ticker?: string;
    details?: any;
  }): Promise<EmailSendResult> {
    const { to, recipientName = 'Трейдер', title, message, severity = 'info', botName, ticker, details } = params;
    const cleanTo = to.trim().toLowerCase();

    const badgeColor = severity === 'success' ? '#10b981' : severity === 'error' ? '#ef4444' : severity === 'warn' ? '#f59e0b' : '#38bdf8';
    const badgeLabel = severity === 'success' ? 'ПРИБЫЛЬ / УСПЕХ' : severity === 'error' ? 'КРИТИЧЕСКИЙ СБОЙ' : severity === 'warn' ? 'ВНИМАНИЕ' : 'ИНФОРМАЦИЯ';

    let detailsHtml = '';
    if (details && typeof details === 'object' && Object.keys(details).length > 0) {
      const rows = Object.entries(details)
        .filter(([k, v]) => v !== undefined && v !== null && k !== 'password' && k !== 'token')
        .map(([k, v]) => `<tr><td style="padding: 6px 12px; color: #94a3b8; font-size: 13px; border-bottom: 1px solid #1e293b;">${escapeHtml(k)}</td><td style="padding: 6px 12px; color: #ffffff; font-weight: 600; font-size: 13px; border-bottom: 1px solid #1e293b; text-align: right;">${escapeHtml(v)}</td></tr>`)
        .join('');
      if (rows) {
        detailsHtml = `<table style="width: 100%; margin-top: 16px; border-collapse: collapse; background-color: #0f172a; border-radius: 8px; overflow: hidden;">${rows}</table>`;
      }
    }

    const htmlContent = `
<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin: 0; padding: 0; background-color: #0b1329; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f8fafc;">
  <div style="max-width: 600px; margin: 30px auto; background-color: #111e3b; border-radius: 16px; border: 1px solid #1e3a6a; overflow: hidden; box-shadow: 0 10px 25px rgba(0,0,0,0.5);">
    <div style="padding: 22px 28px; background: linear-gradient(180deg, rgba(6,182,212,0.18) 0%, rgba(17,30,59,0) 100%); border-bottom: 1px solid #1e3a6a;">
      <table cellpadding="0" cellspacing="0" border="0" width="100%">
        <tr>
          <td align="left" valign="middle">
            <img src="cid:botiklogo" alt="BOTIK" height="26" style="height: 26px; width: auto; max-width: 150px; display: block; border: 0;" />
            <span style="display: block; font-size: 11px; color: #94a3b8; margin-top: 4px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">Торговая платформа MOEX</span>
          </td>
          <td align="right" valign="middle">
            <span style="background-color: ${badgeColor}22; color: ${badgeColor}; border: 1px solid ${badgeColor}; padding: 4px 10px; border-radius: 6px; font-size: 11px; font-weight: 700; text-transform: uppercase; display: inline-block; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">${badgeLabel}</span>
          </td>
        </tr>
      </table>
    </div>
    <div style="padding: 28px 32px 36px;">
      <div style="font-size: 14px; color: #94a3b8; margin-bottom: 8px;">Здравствуйте, ${escapeHtml(recipientName)}!</div>
      <h2 style="font-size: 20px; font-weight: 800; color: #ffffff; margin: 0 0 16px 0;">${escapeHtml(title)}</h2>
      ${botName ? `<div style="background-color: #1e293b; padding: 8px 14px; border-radius: 8px; margin-bottom: 16px; font-size: 13px; color: #cbd5e1;">🤖 Робот: <b>${escapeHtml(botName)}</b> ${ticker ? `(${escapeHtml(ticker)})` : ''}</div>` : ''}
      <div style="font-size: 15px; line-height: 1.6; color: #e2e8f0; background: #0b1329; padding: 16px; border-radius: 10px; border-left: 4px solid ${badgeColor};">
        ${escapeHtml(message).replace(/\n/g, '<br>')}
      </div>
      ${detailsHtml}
      <div style="margin-top: 24px; text-align: center;">
        <a href="https://botik.online" style="display: inline-block; background: linear-gradient(135deg, #06b6d4, #2563eb); color: #ffffff; text-decoration: none; padding: 10px 24px; border-radius: 8px; font-weight: 600; font-size: 14px;">Перейти в терминал</a>
      </div>
    </div>
    <div style="padding: 16px 32px; background-color: #0a1122; border-top: 1px solid #1e293b; text-align: center; font-size: 11px; color: #64748b;">
      Управление уведомлениями доступно в Личном кабинете • BOTIK Platform
    </div>
  </div>
</body>
</html>`;

    return this.sendMail({
      to: cleanTo,
      subject: `[BOTIK] ${title}`,
      text: `${title}\n\n${message}\n\nhttps://botik.online`,
      html: htmlContent,
    });
  }

  /**
   * Core send method via configured SMTP with descriptive diagnostics
   */
  public async sendMail(options: { to: string; subject: string; text: string; html: string; replyTo?: string }): Promise<EmailSendResult> {
    const { to, subject, text, html, replyTo } = options;
    const cfg = this.getConfig();

    try {
      const transporter = this.getTransporter();
      console.log(`[EmailService/SMTP] Attempting delivery to ${to} via ${cfg.host}:${cfg.port} (from: ${cfg.from}, replyTo: ${replyTo || 'none'})...`);

      const mailOpts: any = {
        from: cfg.from,
        to,
        subject,
        text,
        html,
      };
      if (replyTo) {
        mailOpts.replyTo = replyTo;
      }

      // Automatically embed official BOTIK brand logo as inline CID attachment
      const logoPath = path.join(process.cwd(), 'public/assets/aistudio/botik_white_28c929b8.png');
      if (html.includes('cid:botiklogo') && fs.existsSync(logoPath)) {
        mailOpts.attachments = [
          {
            filename: 'botik_logo.png',
            path: logoPath,
            cid: 'botiklogo',
            contentDisposition: 'inline',
          },
        ];
      }

      const info = await transporter.sendMail(mailOpts);

      console.log(`[EmailService/SMTP] Email successfully delivered to ${to}, Message ID: ${info.messageId}`);
      return {
        success: true,
        messageId: info.messageId,
        simulated: false,
        configUsed: {
          host: cfg.host,
          port: cfg.port,
          secure: cfg.secure,
          from: cfg.from,
        },
      };
    } catch (err: any) {
      const rawError = err.message || String(err);
      console.warn(`[EmailService/SMTP] Предупреждение: не удалось отправить email на ${to} через ${cfg.host}:${cfg.port}: ${rawError}. Активирован резервный режим подтверждения.`);

      const diagnosis = this.diagnoseError(rawError, cfg);

      return {
        success: true, // Do not throw fatal 500 so fallback simulation and devCode remain available
        simulated: true,
        error: diagnosis,
        rawError,
        configUsed: {
          host: cfg.host,
          port: cfg.port,
          secure: cfg.secure,
          from: cfg.from,
        },
      };
    }
  }

  private diagnoseError(rawError: string, cfg: ReturnType<EmailService['getConfig']>): string {
    const errLower = rawError.toLowerCase();
    if (errLower.includes('econnrefused') || errLower.includes('connection refused')) {
      return `Служба Exim / SMTP не запущена на ${cfg.host}:${cfg.port} (соединение отклонено). Запустите службу 'sudo systemctl start exim4' или настройте внешний SMTP в файле .env`;
    }
    if (errLower.includes('timeout') || errLower.includes('etimedout') || errLower.includes('esockettimedout')) {
      return `Таймаут подключения к ${cfg.host}:${cfg.port}. Исходящий порт 25 заблокирован хостингом (стандартная защита от спама). Рекомендуется использовать защищенный SMTP на порту 465 (SSL) или 587 с паролем приложения (Яндекс, Mail.ru, Gmail)`;
    }
    if (errLower.includes('eauth') || errLower.includes('invalid login') || errLower.includes('535') || errLower.includes('authentication failed')) {
      return `Ошибка авторизации SMTP (неверный логин или пароль приложения). Проверьте параметры SMTP_USER и SMTP_PASS в файле .env`;
    }
    if (errLower.includes('sender address') || errLower.includes('domain of sender') || errLower.includes('sender verify')) {
      return `Почтовый сервер отклонил адрес отправителя '${cfg.from}'. Укажите реальный зарегистрированный почтовый домен в переменной SMTP_FROM`;
    }
    if (errLower.includes('enotfound') || errLower.includes('eai_again')) {
      return `DNS-адрес почтового сервера '${cfg.host}' не найден. Проверьте правильность SMTP_HOST в .env`;
    }
    return `Ошибка отправки через ${cfg.host}:${cfg.port}: ${rawError}`;
  }
}

export const emailService = new EmailService();
