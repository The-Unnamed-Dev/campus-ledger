import { ReactNode } from 'react';
import Svg, { Circle, Path, Rect } from 'react-native-svg';
import { colors } from '../theme/tokens';

export type IconName =
  | 'home'
  | 'chart'
  | 'plus'
  | 'plusSolid'
  | 'x'
  | 'sprout'
  | 'flag'
  | 'gear'
  | 'flame'
  | 'up'
  | 'down'
  | 'download'
  | 'right'
  | 'left'
  | 'check'
  | 'copy'
  | 'inbox'
  | 'search'
  | 'wallet'
  | 'back'
  | 'shield'
  | 'coin'
  | 'file'
  | 'bell'
  | 'calendar'
  | 'sunny'
  | 'cloudy'
  | 'overcast'
  | 'rainy';

// 路径照搬 Demo v0.3 quest.js 的图标定义。
function glyph(name: IconName): ReactNode {
  switch (name) {
    case 'home':
      return <Path d="M4 11l8-6.5 8 6.5v8.5a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z" />;
    case 'chart':
      return <Path d="M5 20V11M10 20V5M15 20v-7M20 20V8" />;
    case 'plusSolid':
      return <Path d="M9.5 2h5v7.5H22v5h-7.5V22h-5v-7.5H2v-5h7.5z" stroke="none" />;
    case 'plus':
      return <Path d="M12 5v14M5 12h14" />;
    case 'x':
      return <Path d="M6 6l12 12M18 6L6 18" />;
    case 'sprout':
      return (
        <>
          <Path d="M12 21v-8" />
          <Path d="M12 13c-4.5 0-7-2.6-7-7 4.5 0 7 2.4 7 7z" />
          <Path d="M12 15c0-3.6 2.3-6 6.5-6 0 3.6-2.4 6-6.5 6z" />
        </>
      );
    case 'flag':
      return <Path d="M5 21V4M5 4h11l-2 4 2 4H5" />;
    case 'gear':
      return (
        <>
          <Circle cx="12" cy="12" r="3" />
          <Path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
        </>
      );
    case 'flame':
      return (
        <Path
          d="M12 22c4 0 7-2.7 7-6.6 0-3.1-2-5.3-3.5-7-.4 1.6-1.3 2.6-2.4 3C13.5 8 12 4.5 9 2c.3 3-1.5 5.3-3 7.1C4.8 10.6 5 12.2 5 15.4 5 19.3 8 22 12 22z"
          fill={colors.flameFill}
          stroke={colors.flameEdge}
        />
      );
    case 'up':
      return <Path d="M12 19V5M6 11l6-6 6 6" />;
    case 'down':
      return <Path d="m6 9 6 6 6-6" />;
    case 'download':
      return <Path d="M12 3v12m-5-5 5 5 5-5M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4" />;
    case 'right':
      return <Path d="M9 6l6 6-6 6" />;
    case 'left':
      return <Path d="M15 6l-6 6 6 6" />;
    case 'check':
      return <Path d="M5 12.5l4.5 4.5L19 7.5" />;
    case 'copy':
      return (
        <>
          <Rect x="8" y="8" width="12" height="12" rx="2" />
          <Path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
        </>
      );
    case 'inbox':
      return (
        <>
          <Path d="M4 13l2.5-7h11L20 13v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" />
          <Path d="M4 13h4.5l1 2h5l1-2H20" />
        </>
      );
    case 'search':
      return (
        <>
          <Circle cx="11" cy="11" r="6.5" />
          <Path d="M20 20l-4.2-4.2" />
        </>
      );
    case 'wallet':
      return (
        <>
          <Rect x="3" y="6" width="18" height="13" rx="2.5" />
          <Path d="M3 9.5h13a2 2 0 0 1 2 2v0a2 2 0 0 1-2 2h-2" />
          <Path d="M6 6l9-3 1.5 3" />
        </>
      );
    case 'back':
      return <Path d="M20 7H9.5a5 5 0 0 0 0 10H12M8 3L4 7l4 4" />;
    case 'shield':
      return <Path d="M12 3l7 3v5c0 4.6-3 8.4-7 10-4-1.6-7-5.4-7-10V6zM9 12l2 2 4-4" />;
    case 'coin':
      return (
        <>
          <Circle cx="12" cy="12" r="8.5" fill={colors.primary} stroke={colors.primaryLow} />
          <Path d="M9.5 8.5l2.5 3 2.5-3M12 11.5v4.5M9.8 13h4.4" stroke={colors.onPrimary} strokeWidth={1.7} />
        </>
      );
    case 'file':
      return <Path d="M7 3h7l5 5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM14 3v5h5M9 13h6M9 17h6" />;
    case 'bell':
      return <Path d="M18 9a6 6 0 0 0-12 0c0 4-1 5.5-2.5 7.2-.3.4 0 .8.5.8h16c.5 0 .8-.4.5-.8C19 14.5 18 13 18 9ZM10.3 20a2 2 0 0 0 3.4 0" />;
    case 'calendar':
      return <><Rect x="3" y="5" width="18" height="16" rx="2" /><Path d="M7 3v4M17 3v4M3 11h18M7 15h2M13 15h2M7 18h2" /></>;
    case 'sunny':
      return <><Circle cx="12" cy="12" r="4" /><Path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></>;
    case 'cloudy':
      return (
        <>
          <Path d="M12 7.9a3.8 3.8 0 1 1 5.5 4.6M15.6 2.25v1.35M10.7 4.4l.95.95M20.5 4.4l-.95.95M21.15 9.2h1.35" />
          <Path d="M6 19.5h9a3.1 3.1 0 0 0 .15-6.2 4.2 4.2 0 0 0-8 .65A2.9 2.9 0 1 0 6 19.5Z" />
        </>
      );
    case 'overcast':
      return <Path d="M6 18h12a3.5 3.5 0 0 0 .5-7 5 5 0 0 0-9.5-.6A4 4 0 1 0 6 18Z" />;
    case 'rainy':
      return <Path d="M7 15.5H18a3.5 3.5 0 0 0 .5-7A5 5 0 0 0 9 8a4 4 0 1 0-2 7.5ZM8 19l-1 2.5m6-2.5-1 2.5m6-2.5-1 2.5" />;
  }
}

export function Icon({
  name,
  size = 24,
  color = colors.text,
}: {
  name: IconName;
  size?: number;
  color?: string;
}) {
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={name === 'plusSolid' ? color : 'none'}
      stroke={color}
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {glyph(name)}
    </Svg>
  );
}
