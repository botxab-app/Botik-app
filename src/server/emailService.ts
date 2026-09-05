import nodemailer from 'nodemailer';

export interface EmailSendResult {
  success: boolean;
  messageId?: string;
  simulated?: boolean;
  error?: string;
  rawError?: string;
  configUsed?: {
    host: string;
    port: number;
    secure: boolean;
    from: string;
  };
}

class EmailService {
  private transporter: nodemailer.Transporter | null = null;
  private lastConfigSignature = '';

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
    const ignoreTls = process.env.SMTP_IGNORE_TLS !== 'false';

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

  private getTransporter(): nodemailer.Transporter {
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
    const recipientName = name?.trim() || 'Трейдер';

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
      <h1 class="logo-text">BOTIK</h1>
      <div class="subtitle">Интеллектуальная торговая платформа и роботы БКС</div>
    </div>
    <div class="content">
      <div class="greeting">Здравствуйте, ${recipientName}!</div>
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
    <div class="logo">BOTIK</div>
    <p>Был получен запрос на восстановление пароля для вашей учетной записи.</p>
    <div class="code">${code}</div>
    <p style="font-size: 13px; color: #94a3b8;">Код действителен 10 минут. Если вы не отправляли данный запрос, проигнорируйте письмо.</p>
  </div>
</body>
</html>
`;

    const textContent = `Ваш код для сброса пароля BOTIK: ${code}\nКод действителен 10 минут.`;

    return this.sendMail({
      to: cleanTo,
      subject,
      text: textContent,
      html: htmlContent,
    });
  }

  /**
   * Core send method via configured SMTP with descriptive diagnostics
   */
  private async sendMail(options: { to: string; subject: string; text: string; html: string }): Promise<EmailSendResult> {
    const { to, subject, text, html } = options;
    const cfg = this.getConfig();

    try {
      const transporter = this.getTransporter();
      console.log(`[EmailService/SMTP] Attempting delivery to ${to} via ${cfg.host}:${cfg.port} (from: ${cfg.from})...`);

      const info = await transporter.sendMail({
        from: cfg.from,
        to,
        subject,
        text,
        html,
      });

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
