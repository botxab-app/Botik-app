import React, { useId } from 'react';

interface BrandLogoProps {
  size?: 'sm' | 'md' | 'lg' | 'xl';
  variant?: 'dark' | 'light' | 'auto';
  showSubtitle?: boolean;
  subtitle?: string;
  badge?: React.ReactNode;
  className?: string;
  onClick?: () => void;
}

export const BotikRobotIcon: React.FC<{ className?: string; idSuffix?: string }> = ({
  className = 'w-8 h-8',
  idSuffix,
}) => {
  const generatedId = useId();
  const gradId = `botik-grad-${idSuffix || generatedId.replace(/:/g, '')}`;

  return (
    <svg
      viewBox="0 0 100 100"
      className={`${className} shrink-0 inline-block align-middle`}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-label="BOTIK Robot Logo Icon"
    >
      <defs>
        <linearGradient id={gradId} x1="10%" y1="10%" x2="90%" y2="90%">
          <stop offset="0%" stopColor="#25D6B6" />
          <stop offset="35%" stopColor="#30BDE0" />
          <stop offset="68%" stopColor="#6366F1" />
          <stop offset="100%" stopColor="#A855F7" />
        </linearGradient>
      </defs>

      {/* Top Antenna Ball */}
      <circle cx="50" cy="11" r="6.5" fill={`url(#${gradId})`} />
      {/* Top Antenna Post */}
      <rect x="47" y="16" width="6" height="12" rx="3" fill={`url(#${gradId})`} />

      {/* Head Outer Body + Left & Right ear bumpers + Inner Circle Cutout */}
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M 50 26 C 68.22 26 83.25 39.53 85.64 57.1 C 89.96 58.74 93 62.98 93 67.9 C 93 73.12 89.67 77.56 85.03 79.08 C 80.08 89.37 69.32 96.4 50 96.4 C 30.68 96.4 19.92 89.37 14.97 79.08 C 10.33 77.56 7 73.12 7 67.9 C 7 62.98 10.04 58.74 14.36 57.1 C 16.75 39.53 31.78 26 50 26 Z M 50 44 C 37.3 44 27 54.3 27 67 C 27 79.7 37.3 90 50 90 C 62.7 90 73 79.7 73 67 C 73 54.3 62.7 44 50 44 Z"
        fill={`url(#${gradId})`}
      />
    </svg>
  );
};

export const BrandLogo: React.FC<BrandLogoProps> = ({
  size = 'md',
  variant = 'auto',
  showSubtitle = false,
  subtitle,
  badge,
  className = '',
  onClick,
}) => {
  // Dimensions and typographic scales
  const config = {
    sm: {
      text: 'text-xl leading-none',
      icon: 'w-6 h-6',
      gap: 'gap-0.5',
      subtext: 'text-[9px]',
    },
    md: {
      text: 'text-2xl sm:text-[28px] leading-none',
      icon: 'w-7 h-7 sm:w-8 sm:h-8',
      gap: 'gap-0.5 sm:gap-1',
      subtext: 'text-[10px] sm:text-xs',
    },
    lg: {
      text: 'text-3xl sm:text-4xl leading-none',
      icon: 'w-9 h-9 sm:w-11 sm:h-11',
      gap: 'gap-1 sm:gap-1.5',
      subtext: 'text-xs sm:text-sm',
    },
    xl: {
      text: 'text-4xl sm:text-6xl leading-none',
      icon: 'w-12 h-12 sm:w-16 sm:h-16',
      gap: 'gap-1.5 sm:gap-2',
      subtext: 'text-sm sm:text-base',
    },
  }[size];

  const getTextColor = () => {
    if (variant === 'light') return 'text-[#06214D]';
    if (variant === 'dark') return 'text-white';
    return 'text-[#06214D] dark:text-white';
  };

  const getSubtitleColor = () => {
    if (variant === 'light') return 'text-gray-500';
    if (variant === 'dark') return 'text-slate-400';
    return 'text-gray-500 dark:text-slate-400';
  };

  return (
    <div
      onClick={onClick}
      className={`inline-flex items-center gap-2 sm:gap-3 group select-none ${
        onClick ? 'cursor-pointer' : ''
      } ${className}`}
    >
      {/* BOTIK Wordmark with Integrated Robot Mascot as Letter 'O' */}
      <div className="flex flex-col justify-center">
        <div className="flex items-center">
          <div
            className={`flex items-center ${config.gap} font-black tracking-tight font-sans ${getTextColor()} transition-colors duration-200`}
            style={{ fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" }}
          >
            {/* Letter 'B' */}
            <span className={`${config.text} font-black tracking-tighter`}>B</span>

            {/* Mascot Robot as Letter 'O' */}
            <BotikRobotIcon className={`${config.icon} group-hover:scale-105 transition-transform duration-200`} />

            {/* Letters 'TIK' */}
            <span className={`${config.text} font-black tracking-tight`}>TIK</span>
          </div>

          {badge && <div className="shrink-0 ml-2">{badge}</div>}
        </div>

        {showSubtitle && subtitle && (
          <span
            className={`font-medium tracking-wide ${config.subtext} ${getSubtitleColor()} mt-0.5`}
          >
            {subtitle}
          </span>
        )}
      </div>
    </div>
  );
};

