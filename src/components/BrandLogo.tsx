import React from 'react';

interface BrandLogoProps {
  size?: 'sm' | 'md' | 'lg' | 'xl';
  variant?: 'dark' | 'light' | 'auto';
  showSubtitle?: boolean;
  subtitle?: string;
  badge?: React.ReactNode;
  iconPosition?: 'left' | 'right';
  className?: string;
  onClick?: () => void;
  showIcon?: boolean;
}

/**
 * 3D/Neon Robot Mascot matching the uploaded BOTIK header logo:
 * - Top vertical antenna with round glowing light bulb
 * - Rounded rectangle helmet with cyan-to-magenta neon gradient rim
 * - Left ear in cyan, right ear in magenta
 * - Dark gloss visor with glowing cyan eyes and smiling mouth
 * - Curved gradient neck / collar pedestal (cyan to pink/magenta)
 */
export const BotikRobotMascot: React.FC<{
  className?: string;
  idSuffix?: string;
}> = ({ className = 'w-9 h-9', idSuffix = '' }) => {
  const s = idSuffix ? `-${idSuffix}` : '';

  return (
    <svg
      viewBox="0 0 100 95"
      className={`${className} shrink-0 inline-block align-middle select-none transition-transform duration-200`}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-label="BOTIK Robot Mascot"
    >
      <defs>
        {/* Antenna Stem & Bulb Gradient */}
        <linearGradient id={`mascot-antenna-grad${s}`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#E0F2FE" />
          <stop offset="50%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#0284C7" />
        </linearGradient>

        {/* Helmet Rim Gradient (Cyan -> Indigo -> Magenta/Pink) */}
        <linearGradient id={`mascot-rim-grad${s}`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#00F0FF" />
          <stop offset="35%" stopColor="#38BDF8" />
          <stop offset="70%" stopColor="#C084FC" />
          <stop offset="100%" stopColor="#F43F5E" />
        </linearGradient>

        {/* Outer Glow Stroke */}
        <linearGradient id={`mascot-stroke-grad${s}`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="50%" stopColor="#818CF8" />
          <stop offset="100%" stopColor="#FB7185" />
        </linearGradient>

        {/* Left Ear (Cyan) */}
        <linearGradient id={`mascot-ear-left${s}`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#0284C7" />
        </linearGradient>

        {/* Right Ear (Magenta/Pink) */}
        <linearGradient id={`mascot-ear-right${s}`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#FB7185" />
          <stop offset="100%" stopColor="#E11D48" />
        </linearGradient>

        {/* Dark Visor Background */}
        <radialGradient id={`mascot-visor-bg${s}`} cx="50%" cy="40%" r="65%">
          <stop offset="0%" stopColor="#0C1427" />
          <stop offset="85%" stopColor="#040814" />
          <stop offset="100%" stopColor="#02040A" />
        </radialGradient>

        {/* Torso/Collar Base Gradient */}
        <linearGradient id={`mascot-collar-grad${s}`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#00F0FF" />
          <stop offset="45%" stopColor="#38BDF8" />
          <stop offset="80%" stopColor="#C084FC" />
          <stop offset="100%" stopColor="#F43F5E" />
        </linearGradient>

        {/* Cyan Neon Glow Filter for Eyes & Mouth */}
        <filter id={`mascot-cyan-glow${s}`} x="-30%" y="-30%" width="160%" height="160%">
          <feDropShadow dx="0" dy="0" stdDeviation="1.5" floodColor="#00F0FF" floodOpacity="0.9" />
        </filter>
      </defs>

      {/* 1. BOTTOM COLLAR / SHOULDERS */}
      <path
        d="M 24 88 C 24 74 38 68 50 68 C 62 68 76 74 76 88 C 76 90 74 91 71 91 L 29 91 C 26 91 24 90 24 88 Z"
        fill={`url(#mascot-collar-grad${s})`}
      />

      {/* 2. TOP ANTENNA */}
      {/* Stem */}
      <rect
        x="48"
        y="8"
        width="4"
        height="12"
        rx="2"
        fill={`url(#mascot-antenna-grad${s})`}
      />
      {/* Glowing Bulb */}
      <circle
        cx="50"
        cy="7"
        r="5.5"
        fill="#E0F2FE"
        stroke="#38BDF8"
        strokeWidth="1.5"
      />

      {/* 3. SIDE EARS */}
      {/* Left Ear */}
      <rect
        x="4"
        y="33"
        width="8"
        height="18"
        rx="4"
        fill={`url(#mascot-ear-left${s})`}
      />
      {/* Right Ear */}
      <rect
        x="88"
        y="33"
        width="8"
        height="18"
        rx="4"
        fill={`url(#mascot-ear-right${s})`}
      />

      {/* 4. HELMET OUTER RIM */}
      <rect
        x="10"
        y="16"
        width="80"
        height="52"
        rx="24"
        fill={`url(#mascot-rim-grad${s})`}
        stroke={`url(#mascot-stroke-grad${s})`}
        strokeWidth="1.5"
      />

      {/* 5. VISOR (Dark Inner Screen) */}
      <rect
        x="17"
        y="23"
        width="66"
        height="38"
        rx="18"
        fill={`url(#mascot-visor-bg${s})`}
        stroke="#0F172A"
        strokeWidth="1.2"
      />

      {/* 6. GLOWING CYAN FACE (Eyes & Smile) */}
      <g filter={`url(#mascot-cyan-glow${s})`}>
        {/* Left Eye */}
        <circle
          cx="34"
          cy="40"
          r="4.5"
          fill="#00F0FF"
        />

        {/* Right Eye */}
        <circle
          cx="66"
          cy="40"
          r="4.5"
          fill="#00F0FF"
        />

        {/* Curved Smile Mouth */}
        <path
          d="M 44 44 Q 50 51 56 44"
          stroke="#00F0FF"
          strokeWidth="3"
          strokeLinecap="round"
          fill="none"
        />
      </g>
    </svg>
  );
};

// Aliases for backwards compatibility
export const BotikRobotIcon = BotikRobotMascot;
export const BotikBrandIcon = BotikRobotMascot;
export const BotikSpeechBubbleIcon = BotikRobotMascot;
export const BotikChatBubbleIcon = BotikRobotMascot;

/**
 * BrandLogo Component
 * Renders the official BOTIK logo across all pages, headers, and footers in light and dark themes.
 */
export const BrandLogo: React.FC<BrandLogoProps> = ({
  size = 'md',
  variant = 'auto',
  showSubtitle = false,
  subtitle,
  badge,
  className = '',
  onClick,
}) => {
  // Scaling configuration for the logo image matching original font cap-height 1:1
  const config = {
    sm: {
      img: 'h-3.5 sm:h-4',
      subtext: 'text-[9px]',
    },
    md: {
      img: 'h-5 sm:h-[21px]',
      subtext: 'text-[10px] sm:text-xs',
    },
    lg: {
      img: 'h-6 sm:h-7',
      subtext: 'text-xs sm:text-sm',
    },
    xl: {
      img: 'h-8 sm:h-9',
      subtext: 'text-sm sm:text-base',
    },
  }[size];

  const getImageClasses = () => {
    if (variant === 'light') {
      return '';
    }
    if (variant === 'dark') {
      return 'drop-shadow-[0_0_14px_rgba(99,102,241,0.35)] brightness-105';
    }
    // auto mode: responsive to light and dark theme
    return 'dark:drop-shadow-[0_0_14px_rgba(99,102,241,0.35)] dark:brightness-105';
  };

  const getSubtitleClasses = () => {
    if (variant === 'light') return 'text-slate-500';
    if (variant === 'dark') return 'text-slate-400';
    return 'text-slate-500 dark:text-slate-400';
  };

  return (
    <div
      onClick={onClick}
      className={`inline-flex items-center gap-2 group select-none ${
        onClick ? 'cursor-pointer' : ''
      } ${className}`}
    >
      <div className="flex flex-col justify-center">
        <div className="flex items-center gap-2">
          <img
            src="/assets/aistudio/botik_white_28c929b8.png"
            alt="BOTIK"
            className={`${config.img} w-auto object-contain select-none transition-transform duration-200 group-hover:scale-[1.02] ${getImageClasses()}`}
            draggable={false}
          />
          {badge && <div className="shrink-0">{badge}</div>}
        </div>

        {showSubtitle && subtitle && (
          <span
            className={`font-medium tracking-wide ${config.subtext} ${getSubtitleClasses()} mt-0.5`}
          >
            {subtitle}
          </span>
        )}
      </div>
    </div>
  );
};


