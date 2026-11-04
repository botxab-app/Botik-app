import React, { useState, useEffect, useRef, useCallback } from 'react';
import { X, ChevronLeft, ChevronRight } from 'lucide-react';
import {
  PromoBannerItem,
  PromoBannersConfig,
  BannerColorTheme,
  BannerIllustrationType,
  BannerInternalTarget,
} from '../../types/banner';
import { bannerApiService } from '../../services/bannerApiService';

export interface ThemePalette {
  id: BannerColorTheme;
  name: string;
  bgGradient: string;
  borderClass: string;
  glowTopLeft: string;
  glowRight: string;
  glowBottomLeft: string;
  gridStroke: string;
  primaryStop1: string;
  primaryStop2: string;
  primaryStop3: string;
  accentStop1: string;
  accentStop2: string;
  ringStop1: string;
  ringStop2: string;
  sparkleColor: string;
  badgeBg: string;
}

export const BANNER_THEME_PALETTES: Record<BannerColorTheme, ThemePalette> = {
  purple: {
    id: 'purple',
    name: 'Фиолетовый неон (Veles Style)',
    bgGradient: 'linear-gradient(105deg, #130428 0%, #24074d 38%, #3c0d7a 72%, #230648 100%)',
    borderClass: 'border-purple-500/30',
    glowTopLeft: 'radial-gradient(circle, rgba(168, 85, 247, 0.52) 0%, rgba(126, 34, 206, 0.18) 45%, transparent 72%)',
    glowRight: 'radial-gradient(circle, rgba(192, 38, 211, 0.55) 0%, rgba(124, 58, 237, 0.25) 48%, transparent 75%)',
    glowBottomLeft: 'radial-gradient(circle, rgba(139, 92, 246, 0.42) 0%, transparent 70%)',
    gridStroke: 'rgba(192, 132, 252, 0.16)',
    primaryStop1: '#c084fc',
    primaryStop2: '#7c3aed',
    primaryStop3: '#3b0764',
    accentStop1: '#f0abfc',
    accentStop2: '#9333ea',
    ringStop1: '#f5d0fe',
    ringStop2: '#a855f7',
    sparkleColor: '#d8b4fe',
    badgeBg: 'bg-purple-500/25 text-purple-100 border-purple-400/40',
  },
  emerald: {
    id: 'emerald',
    name: 'Изумрудный профит (Emerald)',
    bgGradient: 'linear-gradient(105deg, #031c18 0%, #06392f 38%, #075946 72%, #042821 100%)',
    borderClass: 'border-emerald-500/30',
    glowTopLeft: 'radial-gradient(circle, rgba(16, 185, 129, 0.48) 0%, rgba(5, 150, 105, 0.16) 45%, transparent 72%)',
    glowRight: 'radial-gradient(circle, rgba(45, 212, 191, 0.5) 0%, rgba(16, 185, 129, 0.22) 48%, transparent 75%)',
    glowBottomLeft: 'radial-gradient(circle, rgba(52, 211, 153, 0.38) 0%, transparent 70%)',
    gridStroke: 'rgba(110, 231, 183, 0.15)',
    primaryStop1: '#6ee7b7',
    primaryStop2: '#059669',
    primaryStop3: '#064e3b',
    accentStop1: '#99f6e4',
    accentStop2: '#0d9488',
    ringStop1: '#ccfbf1',
    ringStop2: '#10b981',
    sparkleColor: '#6ee7b7',
    badgeBg: 'bg-emerald-500/25 text-emerald-100 border-emerald-400/40',
  },
  blue: {
    id: 'blue',
    name: 'Синий океан (Cyber Sapphire)',
    bgGradient: 'linear-gradient(105deg, #051029 0%, #0c2459 38%, #153e8a 72%, #081940 100%)',
    borderClass: 'border-cyan-500/30',
    glowTopLeft: 'radial-gradient(circle, rgba(56, 189, 248, 0.48) 0%, rgba(37, 99, 235, 0.18) 45%, transparent 72%)',
    glowRight: 'radial-gradient(circle, rgba(6, 182, 212, 0.52) 0%, rgba(59, 130, 246, 0.25) 48%, transparent 75%)',
    glowBottomLeft: 'radial-gradient(circle, rgba(96, 165, 250, 0.38) 0%, transparent 70%)',
    gridStroke: 'rgba(125, 211, 252, 0.15)',
    primaryStop1: '#7dd3fc',
    primaryStop2: '#2563eb',
    primaryStop3: '#1e3a8a',
    accentStop1: '#a5f3fc',
    accentStop2: '#0284c7',
    ringStop1: '#e0f2fe',
    ringStop2: '#38bdf8',
    sparkleColor: '#7dd3fc',
    badgeBg: 'bg-cyan-500/25 text-cyan-100 border-cyan-400/40',
  },
  amber: {
    id: 'amber',
    name: 'Золотой турнир (Amber Gold)',
    bgGradient: 'linear-gradient(105deg, #210e03 0%, #4a1d05 38%, #782f08 72%, #331303 100%)',
    borderClass: 'border-amber-500/30',
    glowTopLeft: 'radial-gradient(circle, rgba(245, 158, 11, 0.48) 0%, rgba(217, 119, 6, 0.18) 45%, transparent 72%)',
    glowRight: 'radial-gradient(circle, rgba(251, 191, 36, 0.5) 0%, rgba(234, 88, 12, 0.25) 48%, transparent 75%)',
    glowBottomLeft: 'radial-gradient(circle, rgba(252, 211, 77, 0.36) 0%, transparent 70%)',
    gridStroke: 'rgba(253, 230, 138, 0.15)',
    primaryStop1: '#fde68a',
    primaryStop2: '#d97706',
    primaryStop3: '#78350f',
    accentStop1: '#fef08a',
    accentStop2: '#ea580c',
    ringStop1: '#fef3c7',
    ringStop2: '#f59e0b',
    sparkleColor: '#fcd34d',
    badgeBg: 'bg-amber-500/25 text-amber-100 border-amber-400/40',
  },
};

/**
 * Renders one of the 4 3D-styled vector illustrations with dynamic theme gradients
 */
export const Banner3DIllustration: React.FC<{
  type: BannerIllustrationType;
  palette: ThemePalette;
  uid: string;
}> = ({ type, palette, uid }) => {
  const mainGradId = `main-grad-${uid}`;
  const darkGradId = `dark-grad-${uid}`;
  const accentGradId = `accent-grad-${uid}`;
  const ringGradId = `ring-grad-${uid}`;
  const glowFilterId = `glow-${uid}`;
  const coinGradId = `coin-grad-${uid}`;

  return (
    <svg
      viewBox="0 0 340 220"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className="w-full h-full select-none pointer-events-none overflow-visible"
    >
      <defs>
        <linearGradient id={mainGradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.95" />
          <stop offset="28%" stopColor={palette.primaryStop1} />
          <stop offset="70%" stopColor={palette.primaryStop2} />
          <stop offset="100%" stopColor={palette.primaryStop3} />
        </linearGradient>

        <linearGradient id={darkGradId} x1="0%" y1="0%" x2="80%" y2="100%">
          <stop offset="0%" stopColor={palette.primaryStop2} />
          <stop offset="100%" stopColor={palette.primaryStop3} />
        </linearGradient>

        <linearGradient id={accentGradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="40%" stopColor={palette.accentStop1} />
          <stop offset="100%" stopColor={palette.accentStop2} />
        </linearGradient>

        <linearGradient id={ringGradId} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor={palette.ringStop2} stopOpacity="0.2" />
          <stop offset="50%" stopColor={palette.ringStop1} stopOpacity="0.95" />
          <stop offset="100%" stopColor={palette.accentStop1} stopOpacity="0.85" />
        </linearGradient>

        <linearGradient id={coinGradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={palette.ringStop1} />
          <stop offset="50%" stopColor={palette.primaryStop1} />
          <stop offset="100%" stopColor={palette.primaryStop2} />
        </linearGradient>

        <filter id={glowFilterId} x="-25%" y="-25%" width="150%" height="150%">
          <feGaussianBlur stdDeviation="8" result="blur" />
          <feComposite in="SourceGraphic" in2="blur" operator="over" />
        </filter>
      </defs>

      {/* Ambient Floating '+' and Sparkle Particles (Shared across all 4 illustrations) */}
      <g stroke={palette.sparkleColor} strokeWidth="2.5" strokeLinecap="round" opacity="0.8">
        {/* Top Left Plus */}
        <path d="M58 52 V64 M52 58 H64" />
        {/* Top Right Plus */}
        <path d="M238 22 V32 M233 27 H243" opacity="0.65" />
        {/* Bottom Right Plus */}
        <path d="M276 184 V194 M271 189 H281" opacity="0.75" />
        {/* Small glowing dots */}
        <circle cx="96" cy="30" r="2.5" fill={palette.ringStop1} stroke="none" opacity="0.7" />
        <circle cx="288" cy="95" r="3" fill={palette.ringStop1} stroke="none" opacity="0.6" />
        <circle cx="72" cy="172" r="2" fill={palette.ringStop1} stroke="none" opacity="0.5" />
      </g>

      {/* Back half of the 3D Orbital Swoosh Ring */}
      <path
        d="M 62 142 C 42 108, 118 64, 206 66 C 275 68, 304 98, 274 130"
        stroke={`url(#${ringGradId})`}
        strokeWidth="8"
        strokeLinecap="round"
        opacity="0.45"
      />

      {/* ==================== VARIANT 1: TROPHY CUP & COINS (EXACT SCREENSHOT REPLICA) ==================== */}
      {type === 'trophy' && (
        <g>
          {/* Left Floating 3D Coin (Bitcoin / Crypto Symbol) */}
          <g transform="translate(46, 68) rotate(-18)">
            <ellipse cx="28" cy="31" rx="25" ry="25" fill={palette.primaryStop3} />
            <circle cx="25" cy="27" r="25" fill={`url(#${coinGradId})`} />
            <circle cx="25" cy="27" r="19" fill={palette.primaryStop3} opacity="0.35" />
            <text
              x="25"
              y="35"
              textAnchor="middle"
              fill="#ffffff"
              fontSize="24"
              fontWeight="900"
              fontFamily="system-ui, sans-serif"
            >
              ₿
            </text>
          </g>

          {/* Top Right Floating 3D Coin */}
          <g transform="translate(228, 38) rotate(16)">
            <ellipse cx="22" cy="24" rx="20" ry="20" fill={palette.primaryStop3} />
            <circle cx="20" cy="21" r="20" fill={`url(#${coinGradId})`} />
            <circle cx="20" cy="21" r="15" fill={palette.primaryStop3} opacity="0.38" />
            <text
              x="20"
              y="28"
              textAnchor="middle"
              fill="#ffffff"
              fontSize="19"
              fontWeight="900"
              fontFamily="system-ui, sans-serif"
            >
              ₮
            </text>
          </g>

          {/* Trophy Handles (Left & Right 3D Fins/Wings) */}
          <path
            d="M 128 52 C 92 48, 86 98, 134 118 L 140 104 C 108 92, 110 64, 132 66 Z"
            fill={`url(#${darkGradId})`}
            stroke={palette.primaryStop1}
            strokeWidth="1.5"
          />
          <path
            d="M 222 46 C 258 40, 266 90, 218 114 L 212 100 C 242 86, 240 58, 218 60 Z"
            fill={`url(#${mainGradId})`}
            stroke={palette.ringStop1}
            strokeWidth="1.5"
          />

          {/* Trophy Pedestal & Stem */}
          <path
            d="M 164 134 L 186 132 L 194 166 L 156 168 Z"
            fill={`url(#${mainGradId})`}
          />
          {/* Base Tier 1 */}
          <ellipse cx="176" cy="170" rx="34" ry="9" fill={`url(#${mainGradId})`} />
          <path
            d="M 142 170 C 142 182, 210 182, 210 170 L 216 184 C 216 196, 136 196, 136 184 Z"
            fill={`url(#${darkGradId})`}
          />
          {/* Base Tier 2 (Bottom Plinth) */}
          <ellipse cx="176" cy="186" rx="44" ry="11" fill={`url(#${accentGradId})`} opacity="0.9" />
          <path
            d="M 132 186 C 132 202, 220 202, 220 186 L 222 195 C 222 211, 130 211, 130 195 Z"
            fill={palette.primaryStop3}
          />

          {/* Trophy Main Cup Body (3D Glossy Chalice) */}
          <path
            d="M 122 32 C 122 24, 228 20, 228 28 C 226 94, 204 136, 175 138 C 146 140, 124 98, 122 32 Z"
            fill={`url(#${mainGradId})`}
            filter={`url(#${glowFilterId})`}
          />
          {/* Cup Top Rim 3D Lip */}
          <ellipse
            cx="175"
            cy="29"
            rx="53"
            ry="10"
            transform="rotate(-2 175 29)"
            fill={palette.primaryStop3}
            stroke={palette.ringStop1}
            strokeWidth="2.5"
          />
          {/* Specular 3D Highlight on Left Side of Cup */}
          <path
            d="M 134 42 C 136 84, 150 116, 166 126 C 154 114, 146 82, 146 42 Z"
            fill="#ffffff"
            opacity="0.42"
          />

          {/* Emblem Inside Trophy Cup (Stylized W / Crown) */}
          <path
            d="M 152 62 L 163 92 L 175 72 L 187 92 L 198 62"
            stroke={palette.primaryStop3}
            strokeWidth="6.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity="0.65"
          />
          <path
            d="M 152 60 L 163 90 L 175 70 L 187 90 L 198 60"
            stroke="#ffffff"
            strokeWidth="4.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity="0.9"
          />

          {/* Front Half of the 3D Orbital Swoosh Ring (passes in front of Trophy!) */}
          <path
            d="M 62 142 C 84 176, 186 168, 252 138 C 266 131, 274 126, 278 118"
            stroke={`url(#${ringGradId})`}
            strokeWidth="12"
            strokeLinecap="round"
          />
          <path
            d="M 62 142 C 84 176, 186 168, 252 138"
            stroke="#ffffff"
            strokeWidth="3"
            strokeLinecap="round"
            opacity="0.65"
          />

          {/* Bottom-Right Foreground Floating 3D Coin (Diamond / ETH Symbol) */}
          <g transform="translate(198, 128) rotate(-12)">
            <ellipse cx="32" cy="35" rx="28" ry="28" fill={palette.primaryStop3} />
            <circle cx="29" cy="31" r="28" fill={`url(#${coinGradId})`} stroke={palette.ringStop1} strokeWidth="1.5" />
            <circle cx="29" cy="31" r="21" fill={palette.primaryStop3} opacity="0.4" />
            {/* Diamond Polygon */}
            <polygon points="29,14 40,31 29,37 18,31" fill="#ffffff" opacity="0.95" />
            <polygon points="29,40 40,33 29,48 18,33" fill="#ffffff" opacity="0.75" />
          </g>
        </g>
      )}

      {/* ==================== VARIANT 2: 3D ROCKET & PROFIT CHARTS ==================== */}
      {type === 'rocket' && (
        <g>
          {/* Rising 3D Profit Bars in Background */}
          <g opacity="0.85">
            <rect x="86" y="122" width="18" height="56" rx="5" fill={`url(#${darkGradId})`} stroke={palette.primaryStop1} strokeWidth="1" />
            <rect x="116" y="96" width="18" height="82" rx="5" fill={`url(#${darkGradId})`} stroke={palette.primaryStop1} strokeWidth="1" />
            <rect x="146" y="70" width="18" height="108" rx="5" fill={`url(#${mainGradId})`} />
            <rect x="218" y="54" width="20" height="124" rx="5" fill={`url(#${mainGradId})`} />
          </g>

          {/* Rocket Group Tilted Dynamically */}
          <g transform="translate(178, 106) rotate(28) translate(-178, -106)">
            {/* Rocket Exhaust Flame */}
            <path
              d="M 164 156 C 164 184, 178 206, 178 206 C 178 206, 192 184, 192 156 Z"
              fill={`url(#${accentGradId})`}
              filter={`url(#${glowFilterId})`}
            />
            <path
              d="M 170 156 C 170 174, 178 190, 178 190 C 178 190, 186 174, 186 156 Z"
              fill="#ffffff"
            />

            {/* Rocket Left & Right Wings */}
            <path
              d="M 148 118 L 122 148 L 152 152 Z"
              fill={`url(#${darkGradId})`}
              stroke={palette.ringStop1}
              strokeWidth="1.5"
            />
            <path
              d="M 208 118 L 234 148 L 204 152 Z"
              fill={`url(#${mainGradId})`}
              stroke={palette.ringStop1}
              strokeWidth="1.5"
            />

            {/* Rocket Main Fuselage */}
            <path
              d="M 178 22 C 150 56, 146 108, 152 152 L 204 152 C 210 108, 206 56, 178 22 Z"
              fill={`url(#${mainGradId})`}
              stroke={palette.ringStop1}
              strokeWidth="1.5"
            />
            {/* Specular Highlight */}
            <path
              d="M 176 30 C 160 60, 156 104, 160 144 L 170 144 C 166 104, 168 62, 176 30 Z"
              fill="#ffffff"
              opacity="0.45"
            />

            {/* Rocket Window Porthole */}
            <circle cx="178" cy="86" r="16" fill={palette.primaryStop3} stroke="#ffffff" strokeWidth="3.5" />
            <circle cx="178" cy="86" r="10" fill={`url(#${accentGradId})`} />
            <circle cx="174" cy="82" r="3.5" fill="#ffffff" opacity="0.9" />
          </g>

          {/* Front Orbital Swoosh Ring */}
          <path
            d="M 62 142 C 84 176, 186 168, 252 138 C 266 131, 274 126, 278 118"
            stroke={`url(#${ringGradId})`}
            strokeWidth="11"
            strokeLinecap="round"
          />

          {/* Floating Profit Coin */}
          <g transform="translate(52, 64) rotate(-14)">
            <circle cx="24" cy="24" r="22" fill={`url(#${coinGradId})`} stroke="#ffffff" strokeWidth="1.5" />
            <text x="24" y="31" textAnchor="middle" fill="#ffffff" fontSize="18" fontWeight="900">
              %
            </text>
          </g>
        </g>
      )}

      {/* ==================== VARIANT 3: 3D BONUS GIFT BOX & CRYSTALS ==================== */}
      {type === 'gift' && (
        <g>
          {/* Bursting Crystals / Gems from top of Gift Box */}
          <polygon
            points="175,18 196,46 175,74 154,46"
            fill={`url(#${accentGradId})`}
            stroke="#ffffff"
            strokeWidth="2"
            filter={`url(#${glowFilterId})`}
          />
          <polygon
            points="122,40 142,58 130,84 110,66"
            fill={`url(#${mainGradId})`}
            stroke={palette.ringStop1}
            strokeWidth="1.5"
          />
          <polygon
            points="232,38 248,60 228,82 212,60"
            fill={`url(#${mainGradId})`}
            stroke={palette.ringStop1}
            strokeWidth="1.5"
          />

          {/* 3D Isometric Gift Box Base */}
          {/* Left Face */}
          <polygon
            points="112,102 175,130 175,192 112,162"
            fill={`url(#${mainGradId})`}
            stroke={palette.ringStop1}
            strokeWidth="1.5"
          />
          {/* Right Face */}
          <polygon
            points="238,102 175,130 175,192 238,162"
            fill={`url(#${darkGradId})`}
            stroke={palette.primaryStop1}
            strokeWidth="1.5"
          />
          {/* Vertical Glossy Ribbon on Left & Right Faces */}
          <polygon points="136,113 152,120 152,181 136,174" fill="#ffffff" opacity="0.85" />
          <polygon points="198,120 214,113 214,174 198,181" fill={palette.ringStop1} opacity="0.75" />

          {/* 3D Isometric Box Lid (Slightly Floating / Tilted Open) */}
          <g transform="translate(0, -8)">
            <polygon
              points="104,88 175,62 246,88 175,116"
              fill={`url(#${accentGradId})`}
              stroke="#ffffff"
              strokeWidth="2"
            />
            <polygon
              points="104,88 175,116 175,130 104,102"
              fill={`url(#${mainGradId})`}
            />
            <polygon
              points="246,88 175,116 175,130 246,102"
              fill={`url(#${darkGradId})`}
            />
            {/* 3D Ribbon Bow on Top */}
            <path
              d="M 175 88 C 148 64, 134 86, 175 92 C 216 86, 202 64, 175 88 Z"
              fill="#ffffff"
              stroke={palette.primaryStop2}
              strokeWidth="2"
            />
          </g>

          {/* Front Orbital Swoosh Ring */}
          <path
            d="M 62 142 C 84 176, 186 168, 252 138 C 266 131, 274 126, 278 118"
            stroke={`url(#${ringGradId})`}
            strokeWidth="11"
            strokeLinecap="round"
          />

          {/* Floating Bonus Star Coin */}
          <g transform="translate(54, 72) rotate(-15)">
            <circle cx="24" cy="24" r="22" fill={`url(#${coinGradId})`} stroke="#ffffff" strokeWidth="1.5" />
            <text x="24" y="32" textAnchor="middle" fill="#ffffff" fontSize="22" fontWeight="900">
              ★
            </text>
          </g>
        </g>
      )}

      {/* ==================== VARIANT 4: 3D CYBER SHIELD & PRO DIAMOND ==================== */}
      {type === 'shield' && (
        <g>
          {/* Outer 3D Shield Frame */}
          <path
            d="M 175 20 L 242 46 V 106 C 242 152, 212 184, 175 200 C 138 184, 108 152, 108 106 V 46 L 175 20 Z"
            fill={`url(#${darkGradId})`}
            stroke={palette.ringStop1}
            strokeWidth="3"
            filter={`url(#${glowFilterId})`}
          />
          {/* Inner 3D Beveled Shield Plate */}
          <path
            d="M 175 34 L 228 55 V 104 C 228 142, 204 168, 175 182 C 146 168, 122 142, 122 104 V 55 L 175 34 Z"
            fill={`url(#${mainGradId})`}
            stroke="#ffffff"
            strokeWidth="1.5"
          />
          {/* Left Half Specular Gloss */}
          <path
            d="M 175 34 L 122 55 V 104 C 122 142, 146 168, 175 182 Z"
            fill="#ffffff"
            opacity="0.24"
          />

          {/* Center Glowing 3D Crown / Diamond Core */}
          <polygon
            points="175,66 204,96 175,142 146,96"
            fill={palette.primaryStop3}
            opacity="0.45"
          />
          <polygon
            points="175,62 200,92 175,136 150,92"
            fill="#ffffff"
          />
          <polygon
            points="175,62 200,92 175,136"
            fill={palette.ringStop1}
            opacity="0.85"
          />

          {/* Front Orbital Swoosh Ring */}
          <path
            d="M 62 142 C 84 176, 186 168, 252 138 C 266 131, 274 126, 278 118"
            stroke={`url(#${ringGradId})`}
            strokeWidth="11"
            strokeLinecap="round"
          />

          {/* Floating PRO Badge Coin */}
          <g transform="translate(216, 128) rotate(-10)">
            <circle cx="28" cy="28" r="25" fill={`url(#${coinGradId})`} stroke="#ffffff" strokeWidth="2" />
            <text x="28" y="34" textAnchor="middle" fill="#ffffff" fontSize="14" fontWeight="900">
              PRO
            </text>
          </g>
        </g>
      )}
    </svg>
  );
};

export interface SingleBannerCardProps {
  banner: PromoBannerItem;
  totalSlides?: number;
  activeSlideIndex?: number;
  onSelectSlide?: (idx: number) => void;
  onPrevSlide?: () => void;
  onNextSlide?: () => void;
  onActionClick?: (banner: PromoBannerItem) => void;
  onDismiss?: (banner: PromoBannerItem) => void;
  isPreview?: boolean;
}

/**
 * Single Banner Card Renderer (used in both the live Carousel and the Admin Live Preview)
 */
export const PromoBannerCard: React.FC<SingleBannerCardProps> = ({
  banner,
  totalSlides = 1,
  activeSlideIndex = 0,
  onSelectSlide,
  onPrevSlide,
  onNextSlide,
  onActionClick,
  onDismiss,
  isPreview = false,
}) => {
  const palette = BANNER_THEME_PALETTES[banner.colorTheme] || BANNER_THEME_PALETTES.purple;
  const indicatorCount = Math.max(totalSlides, 2);

  return (
    <div
      className={`relative w-full overflow-hidden rounded-2xl sm:rounded-[22px] border ${palette.borderClass} shadow-lg select-none transition-all duration-300 group`}
      style={{
        background: palette.bgGradient,
      }}
    >
      {/* 1. Ambient Neon Glow Spots (Top-Center/Left, Bottom-Left, Right-Behind-3D) */}
      <div
        className="absolute -top-24 left-[18%] w-72 sm:w-96 h-56 sm:h-72 pointer-events-none"
        style={{ background: palette.glowTopLeft }}
      />
      <div
        className="absolute -bottom-20 -left-10 w-64 sm:w-80 h-52 sm:h-64 pointer-events-none"
        style={{ background: palette.glowBottomLeft }}
      />
      <div
        className="absolute top-1/2 -translate-y-1/2 right-[4%] sm:right-[10%] w-60 sm:w-80 h-60 sm:h-80 pointer-events-none"
        style={{ background: palette.glowRight }}
      />

      {/* 2. Right-Side Cyber Perspective Grid (Matches Veles Reference Screenshot) */}
      <div
        className="absolute inset-0 pointer-events-none opacity-90"
        style={{
          maskImage: 'linear-gradient(to right, transparent 15%, rgba(0,0,0,0.45) 48%, rgba(0,0,0,0.95) 100%)',
          WebkitMaskImage: 'linear-gradient(to right, transparent 15%, rgba(0,0,0,0.45) 48%, rgba(0,0,0,0.95) 100%)',
        }}
      >
        <svg className="w-full h-full" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <pattern
              id={`banner-grid-${banner.id}-${isPreview ? 'prev' : 'live'}`}
              width="38"
              height="38"
              patternUnits="userSpaceOnUse"
            >
              <path
                d="M 38 0 L 0 0 0 38"
                fill="none"
                stroke={palette.gridStroke}
                strokeWidth="1"
              />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill={`url(#banner-grid-${banner.id}-${isPreview ? 'prev' : 'live'})`} />
        </svg>
      </div>

      {/* 3. Right 3D Illustration Layer */}
      <div className="absolute right-0 sm:right-6 lg:right-12 top-1/2 -translate-y-1/2 w-[170px] h-[145px] sm:w-[270px] sm:h-[195px] md:w-[310px] md:h-[210px] pointer-events-none z-10 flex items-center justify-center opacity-95 sm:opacity-100 transition-transform duration-500 group-hover:scale-[1.03]">
        <Banner3DIllustration
          type={banner.illustration || 'trophy'}
          palette={palette}
          uid={`${banner.id}-${banner.colorTheme}-${isPreview ? 'p' : 'l'}`}
        />
      </div>

      {/* 4. Optional Dismiss Button (Top-Right) */}
      {banner.allowDismiss && onDismiss && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onDismiss(banner);
          }}
          title="Скрыть баннер"
          aria-label="Скрыть баннер"
          className="absolute top-3 right-3 z-30 w-7 h-7 rounded-full bg-black/30 hover:bg-black/55 text-white/75 hover:text-white flex items-center justify-center backdrop-blur-xs transition-colors cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      )}

      {/* 5. Left Content Area (2 Text Lines + CTA Button + Bottom Slide Indicators) */}
      <div className="relative z-20 px-5 pt-4 pb-8 sm:px-8 sm:pt-6 sm:pb-10 lg:px-10 lg:pt-7 lg:pb-11 min-h-[152px] sm:min-h-[192px] flex flex-col justify-between max-w-[72%] sm:max-w-[64%] lg:max-w-[60%]">
        <div className="space-y-1.5 sm:space-y-2">
          {banner.badgeText && banner.badgeText.trim() !== '' && (
            <span
              className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold uppercase tracking-wider border backdrop-blur-xs ${palette.badgeBg}`}
            >
              {banner.badgeText}
            </span>
          )}

          <div className="space-y-0.5">
            <h2 className="text-[15px] sm:text-xl md:text-2xl lg:text-[26px] font-extrabold text-white leading-[1.2] tracking-tight drop-shadow-xs line-clamp-2 sm:line-clamp-1">
              {banner.titleLine1 || 'Первая строка заголовка'}
            </h2>
            {banner.titleLine2 && banner.titleLine2.trim() !== '' && (
              <p className="text-[15px] sm:text-xl md:text-2xl lg:text-[26px] font-extrabold text-white leading-[1.2] tracking-tight drop-shadow-xs line-clamp-2 sm:line-clamp-1">
                {banner.titleLine2}
              </p>
            )}
          </div>
        </div>

        {/* White Action Pill Button (Matches "Learn more" button on Screenshot) */}
        {banner.showButton && banner.buttonText && banner.buttonText.trim() !== '' && (
          <div className="mt-3 sm:mt-4">
            <button
              type="button"
              onClick={() => onActionClick && onActionClick(banner)}
              className="inline-flex items-center justify-center px-4 py-1.5 sm:px-6 sm:py-2.5 rounded-xl bg-white hover:bg-gray-100 active:scale-[0.98] text-slate-950 font-bold text-xs sm:text-sm shadow-[0_6px_20px_rgba(0,0,0,0.3)] hover:shadow-[0_8px_25px_rgba(255,255,255,0.25)] transition-all cursor-pointer"
            >
              <span>{banner.buttonText}</span>
            </button>
          </div>
        )}
      </div>

      {/* 6. Bottom-Left Slide Indicators (`— —` just like the screenshot) */}
      <div className="absolute bottom-3 left-5 sm:bottom-4 sm:left-8 lg:left-10 z-30 flex items-center gap-2">
        {totalSlides > 1 ? (
          Array.from({ length: totalSlides }).map((_, idx) => {
            const isActive = idx === activeSlideIndex;
            return (
              <button
                key={idx}
                type="button"
                onClick={() => onSelectSlide && onSelectSlide(idx)}
                aria-label={`Слайд ${idx + 1}`}
                className={`h-1 rounded-full transition-all duration-300 cursor-pointer ${
                  isActive
                    ? 'w-6 sm:w-7 bg-white shadow-[0_0_8px_rgba(255,255,255,0.8)]'
                    : 'w-4 sm:w-5 bg-white/30 hover:bg-white/55'
                }`}
              />
            );
          })
        ) : (
          /* Decorative 2-dash indicator when 1 slide is displayed so it matches the screenshot 1:1 */
          <>
            <span className="h-1 w-5 bg-white/30 rounded-full" />
            <span className="h-1 w-6 bg-white rounded-full shadow-[0_0_8px_rgba(255,255,255,0.8)]" />
          </>
        )}
      </div>

      {/* 7. Subtle Prev/Next Hover Arrows on Desktop when > 1 slide */}
      {totalSlides > 1 && onPrevSlide && onNextSlide && (
        <>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onPrevSlide();
            }}
            aria-label="Предыдущий баннер"
            className="hidden sm:flex absolute left-2 top-1/2 -translate-y-1/2 z-30 w-7 h-7 rounded-full bg-black/25 hover:bg-black/50 text-white/70 hover:text-white items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onNextSlide();
            }}
            aria-label="Следующий баннер"
            className="hidden sm:flex absolute right-2 top-1/2 -translate-y-1/2 z-30 w-7 h-7 rounded-full bg-black/25 hover:bg-black/50 text-white/70 hover:text-white items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </>
      )}
    </div>
  );
};

export interface PromoBannerCarouselProps {
  placement: 'dashboard' | 'presets';
  onInternalNavigate?: (target: BannerInternalTarget) => void;
}

export const PromoBannerCarousel: React.FC<PromoBannerCarouselProps> = ({
  placement,
  onInternalNavigate,
}) => {
  const [config, setConfig] = useState<PromoBannersConfig>(() =>
    bannerApiService.getCachedConfig()
  );
  const [dismissedMap, setDismissedMap] = useState<Record<string, string>>(() =>
    bannerApiService.getDismissedMap()
  );
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const [isHovered, setIsHovered] = useState<boolean>(false);

  // Touch swipe tracking for mobile
  const touchStartX = useRef<number | null>(null);

  useEffect(() => {
    let mounted = true;
    bannerApiService.fetchBannersConfig().then((fresh) => {
      if (mounted && fresh) {
        setConfig(fresh);
      }
    });

    const handleUpdated = (e: Event) => {
      const customEvent = e as CustomEvent<PromoBannersConfig | undefined>;
      if (customEvent.detail) {
        setConfig(customEvent.detail);
      } else {
        setConfig(bannerApiService.getCachedConfig());
      }
      setDismissedMap(bannerApiService.getDismissedMap());
    };

    window.addEventListener('botik-banners-updated', handleUpdated);
    return () => {
      mounted = false;
      window.removeEventListener('botik-banners-updated', handleUpdated);
    };
  }, []);

  // Filter banners active for this placement and not dismissed
  const visibleBanners = (config.banners || []).filter((b) => {
    if (!b.enabled) return false;
    if (placement === 'dashboard' && !b.showOnDashboard) return false;
    if (placement === 'presets' && !b.showOnPresets) return false;
    if (b.allowDismiss) {
      const dismissedStamp = dismissedMap[b.id];
      if (dismissedStamp && dismissedStamp === (b.updatedAt || 'dismissed')) {
        return false;
      }
    }
    return true;
  });

  // Keep activeIndex in bounds
  useEffect(() => {
    if (activeIndex >= visibleBanners.length && visibleBanners.length > 0) {
      setActiveIndex(0);
    }
  }, [visibleBanners.length, activeIndex]);

  const handleNext = useCallback(() => {
    if (visibleBanners.length <= 1) return;
    setActiveIndex((prev) => (prev + 1) % visibleBanners.length);
  }, [visibleBanners.length]);

  const handlePrev = useCallback(() => {
    if (visibleBanners.length <= 1) return;
    setActiveIndex((prev) => (prev - 1 + visibleBanners.length) % visibleBanners.length);
  }, [visibleBanners.length]);

  // Autoplay timer
  useEffect(() => {
    const seconds = config.autoplaySeconds ?? 6;
    if (!config.carouselEnabled || visibleBanners.length <= 1 || seconds <= 0 || isHovered) {
      return;
    }
    const timer = setInterval(() => {
      handleNext();
    }, seconds * 1000);
    return () => clearInterval(timer);
  }, [config.carouselEnabled, config.autoplaySeconds, visibleBanners.length, isHovered, handleNext]);

  if (!config.carouselEnabled || visibleBanners.length === 0) {
    return null;
  }

  const currentBanner = visibleBanners[activeIndex] || visibleBanners[0];

  const handleActionClick = (banner: PromoBannerItem) => {
    bannerApiService.trackBannerClick(banner.id);

    if (banner.actionType === 'url' && banner.actionUrl) {
      const url = banner.actionUrl.trim();
      if (url.startsWith('http://') || url.startsWith('https://')) {
        const a = document.createElement('a');
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      } else if (url.startsWith('/')) {
        window.location.href = url;
      }
      return;
    }

    if (onInternalNavigate) {
      onInternalNavigate(banner.internalTarget || 'presets');
    }
  };

  const handleDismiss = (banner: PromoBannerItem) => {
    bannerApiService.dismissBanner(banner.id, banner.updatedAt);
    setDismissedMap(bannerApiService.getDismissedMap());
  };

  return (
    <div
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      onTouchStart={(e) => {
        touchStartX.current = e.touches[0]?.clientX ?? null;
      }}
      onTouchEnd={(e) => {
        if (touchStartX.current === null || visibleBanners.length <= 1) return;
        const endX = e.changedTouches[0]?.clientX ?? touchStartX.current;
        const diff = touchStartX.current - endX;
        if (Math.abs(diff) > 40) {
          if (diff > 0) handleNext();
          else handlePrev();
        }
        touchStartX.current = null;
      }}
    >
      <PromoBannerCard
        banner={currentBanner}
        totalSlides={visibleBanners.length}
        activeSlideIndex={activeIndex}
        onSelectSlide={(idx) => setActiveIndex(idx)}
        onPrevSlide={handlePrev}
        onNextSlide={handleNext}
        onActionClick={handleActionClick}
        onDismiss={handleDismiss}
      />
    </div>
  );
};
