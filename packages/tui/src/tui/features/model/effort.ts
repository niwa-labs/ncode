import { normalizeTuiEffortOptions } from '../../../application/model-effort.js';
import {
  getTuiThemeSnapshot,
  tuiChalk as chalk,
  tuiColors as colors,
} from '../../theme/runtime.js';

export {
  normalizeTuiEffortOptions,
  resolveTuiEffortChoice,
  supportsTuiEffort,
} from '../../../application/model-effort.js';

/** `-1` moves toward the lightest level, `1` toward the heaviest. */
export type TuiEffortDirection = -1 | 1;

/**
 * Moves one step inside the configured list and clamps at both ends. Wrapping
 * around would let a single keypress jump between the lightest and heaviest
 * level, which is too easy to trigger by accident.
 */
export function cycleTuiEffort(
  options: readonly string[] | undefined,
  current: string | undefined,
  direction: TuiEffortDirection,
): string | undefined {
  const normalized = normalizeTuiEffortOptions(options);
  if (normalized.length === 0) return undefined;
  const currentIndex = current ? normalized.indexOf(current.trim()) : -1;
  const base = currentIndex >= 0 ? currentIndex : Math.floor(normalized.length / 2);
  const next = Math.min(normalized.length - 1, Math.max(0, base + direction));
  return normalized[next];
}

type RgbTuple = readonly [number, number, number];

interface GradientStop {
  readonly pos: number;
  readonly rgb: RgbTuple;
}

interface EffortGradientSpec {
  readonly darkTextHex: string;
  readonly lightTextHex: string;
  readonly fgHex: string;
  readonly bold?: boolean;
  readonly cosmic?: boolean;
  readonly darkStops?: readonly GradientStop[];
  readonly lightStops?: readonly GradientStop[];
}

function hexToRgb(hex: string): RgbTuple {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function rgbToHex([r, g, b]: RgbTuple): string {
  const ch = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${ch(r)}${ch(g)}${ch(b)}`;
}

function makeStops(entries: readonly (readonly [number, string])[]): readonly GradientStop[] {
  return entries.map(([pos, hex]) => ({ pos, rgb: hexToRgb(hex) }));
}

function sampleGradient(stops: readonly GradientStop[], t: number): string {
  const p = Math.max(0, Math.min(1, t));
  for (let i = 0; i < stops.length - 1; i += 1) {
    const a = stops[i]!;
    const b = stops[i + 1]!;
    if (p <= b.pos) {
      const u = (p - a.pos) / Math.max(1e-6, b.pos - a.pos);
      return rgbToHex([
        a.rgb[0] + (b.rgb[0] - a.rgb[0]) * u,
        a.rgb[1] + (b.rgb[1] - a.rgb[1]) * u,
        a.rgb[2] + (b.rgb[2] - a.rgb[2]) * u,
      ]);
    }
  }
  return rgbToHex(stops[stops.length - 1]!.rgb);
}

const EFFORT_GRADIENTS: Readonly<Record<string, EffortGradientSpec>> = {
  off: {
    darkTextHex: colors.dim,
    lightTextHex: colors.dim,
    fgHex: colors.dim,
  },
  default: {
    darkTextHex: '#94a3b8',
    lightTextHex: '#64748b',
    fgHex: '#f1f5f9',
    darkStops: makeStops([
      [0, '#334155'],
      [0.5, '#475569'],
      [1, '#334155'],
    ]),
    lightStops: makeStops([
      [0, '#475569'],
      [0.5, '#64748b'],
      [1, '#475569'],
    ]),
  },
  minimal: {
    darkTextHex: '#75dcdf',
    lightTextHex: '#008e94',
    fgHex: '#f1f5f9',
    darkStops: makeStops([
      [0, '#2c3a4b'],
      [0.5, '#3b4e64'],
      [1, '#2c3a4b'],
    ]),
    lightStops: makeStops([
      [0, '#475569'],
      [0.5, '#64748b'],
      [1, '#475569'],
    ]),
  },
  low: {
    darkTextHex: '#34d399',
    lightTextHex: '#059669',
    fgHex: '#f0fdfa',
    darkStops: makeStops([
      [0, '#0f4c5c'],
      [0.5, '#0e7490'],
      [1, '#14b8a6'],
    ]),
    lightStops: makeStops([
      [0, '#0f766e'],
      [0.5, '#0d9488'],
      [1, '#0891b2'],
    ]),
  },
  medium: {
    darkTextHex: '#67e8f9',
    lightTextHex: '#0284c7',
    fgHex: '#eff6ff',
    darkStops: makeStops([
      [0, '#1e3a8a'],
      [0.5, '#2563eb'],
      [1, '#3b82f6'],
    ]),
    lightStops: makeStops([
      [0, '#1d4ed8'],
      [0.5, '#2563eb'],
      [1, '#3b82f6'],
    ]),
  },
  high: {
    darkTextHex: '#ffa85c',
    lightTextHex: '#d97706',
    fgHex: '#ffffff',
    darkStops: makeStops([
      [0, '#1d4ed8'],
      [0.5, '#0284c7'],
      [1, '#38bdf8'],
    ]),
    lightStops: makeStops([
      [0, '#1d4ed8'],
      [0.5, '#0284c7'],
      [1, '#0ea5e9'],
    ]),
  },
  // MiniMax Code Desktop Xhigh: glowing electric blue.
  xhigh: {
    darkTextHex: '#3b9eff',
    lightTextHex: '#1d4ed8',
    fgHex: '#ffffff',
    bold: true,
    darkStops: makeStops([
      [0, '#1d63ed'],
      [0.35, '#3b9eff'],
      [0.6, '#6ec6ff'],
      [1, '#1d74f5'],
    ]),
    lightStops: makeStops([
      [0, '#1d4ed8'],
      [0.45, '#2563eb'],
      [0.7, '#3b82f6'],
      [1, '#1d4ed8'],
    ]),
  },
  // MiniMax Code Desktop Max & Astra Ultra: cosmic indigo -> vivid violet -> lavender shimmer.
  max: {
    darkTextHex: '#c084fc',
    lightTextHex: '#7c3aed',
    fgHex: '#ffffff',
    bold: true,
    cosmic: true,
    darkStops: makeStops([
      [0, '#3b28cc'],
      [0.32, '#7c3aed'],
      [0.58, '#b66bff'],
      [0.8, '#8b3dff'],
      [1, '#5b21b6'],
    ]),
    lightStops: makeStops([
      [0, '#4338ca'],
      [0.35, '#7c3aed'],
      [0.6, '#9333ea'],
      [1, '#6d28d9'],
    ]),
  },
};

function resolveEffortSpec(effort: string): EffortGradientSpec {
  const normalized = effort.trim().toLowerCase();
  if (normalized === 'off' || normalized === 'none') return EFFORT_GRADIENTS.off!;
  if (normalized === 'default') return EFFORT_GRADIENTS.default!;
  if (normalized === 'minimal' || normalized === 'min') return EFFORT_GRADIENTS.minimal!;
  if (normalized === 'low' || normalized === 'light') return EFFORT_GRADIENTS.low!;
  if (
    normalized === 'medium' ||
    normalized === 'med' ||
    normalized === 'normal' ||
    normalized === 'standard'
  ) {
    return EFFORT_GRADIENTS.medium!;
  }
  if (normalized === 'high') return EFFORT_GRADIENTS.high!;
  if (normalized === 'xhigh' || normalized === 'x-high') return EFFORT_GRADIENTS.xhigh!;
  if (
    normalized === 'max' ||
    normalized === 'maximum' ||
    normalized === 'ultra' ||
    normalized === 'persistent'
  ) {
    return EFFORT_GRADIENTS.max!;
  }
  return EFFORT_GRADIENTS.medium!;
}

export function resolveTuiEffortAccentHex(effort: string, isLight: boolean): string {
  const spec = resolveEffortSpec(effort);
  return isLight ? spec.lightTextHex : spec.darkTextHex;
}

/**
 * Renders an effort label with clean text-only Desktop color hierarchy (no background fill),
 * used in the status bar and `/mode` table.
 */
export function renderTuiEffortText(label: string, effortKey: string): string {
  const spec = resolveEffortSpec(effortKey);
  const isLight = getTuiThemeSnapshot().appearance === 'light';
  const color = isLight ? spec.lightTextHex : spec.darkTextHex;
  return spec.bold ? chalk.bold.hex(color)(label) : chalk.hex(color)(label);
}

/**
 * Renders a compact luminous per-character true-color gradient effort pill for the status bar,
 * inspired by MiniMax Code Desktop (electric blue shimmer for `xhigh`, cosmic violet shimmer
 * for `max`/`ultra`).
 */
export function renderTuiEffortGradientPill(label: string, effortKey: string): string {
  const spec = resolveEffortSpec(effortKey);
  const isLight = getTuiThemeSnapshot().appearance === 'light';
  const stops = isLight ? spec.lightStops : spec.darkStops;
  if (!stops) {
    return chalk.hex(colors.dim)(label);
  }
  const chars = [...` ${label} `];
  return chars
    .map((ch, idx) => {
      const t = chars.length > 1 ? idx / (chars.length - 1) : 0.5;
      const bg = sampleGradient(stops, t);
      return spec.bold
        ? chalk.bold.hex(spec.fgHex).bgHex(bg)(ch)
        : chalk.hex(spec.fgHex).bgHex(bg)(ch);
    })
    .join('');
}

const COSMIC_STAR_PATTERN: ReadonlyMap<number, string> = new Map([
  [2, '·'],
  [5, '•'],
  [9, '·'],
  [13, '·'],
  [17, '✦'],
  [21, '·'],
  [26, '•'],
  [30, '·'],
  [35, '·'],
  [39, '✦'],
  [43, '·'],
]);

/**
 * Renders a Desktop-style luminous gradient effort slider with step notch ticks, a white thumb,
 * cosmic starlight sparkles on `max`/`ultra`, and aligned option labels underneath.
 */
export function renderTuiEffortSlider(
  options: readonly string[],
  active: string | undefined,
  maxWidth: number,
  includeBar = true,
): string[] {
  const isLight = getTuiThemeSnapshot().appearance === 'light';
  const effectiveActive = active ?? options[Math.floor(options.length / 2)] ?? 'medium';
  const spec = resolveEffortSpec(effectiveActive);
  const accentHex = isLight ? spec.lightTextHex : spec.darkTextHex;
  const titleLabel =
    effectiveActive.slice(0, 1).toLocaleUpperCase() + effectiveActive.slice(1);
  const header = `${chalk.hex(colors.muted)('Think effort')} ${chalk.bold.hex(accentHex)(titleLabel)} ${chalk.hex(colors.dim)('(←/→ to switch)')}`;

  const rawLabelLine = options
    .map((option) => (option === active ? `[ ${option} ]` : option))
    .join('  ');
  const styledLabels = options
    .map((option) =>
      option === active
        ? chalk.bold.hex(accentHex)(`[ ${option} ]`)
        : chalk.hex(colors.dim)(option),
    )
    .join('  ');

  if (!includeBar || options.length < 2 || maxWidth < 18) {
    return [header, styledLabels];
  }

  const barWidth = Math.max(18, Math.min(44, maxWidth, Math.max(rawLabelLine.length, 28)));
  const activeIndex = Math.max(0, options.indexOf(effectiveActive));
  const lastIndex = Math.max(1, options.length - 1);
  const stops = (isLight ? spec.lightStops : spec.darkStops) ?? EFFORT_GRADIENTS.medium!.darkStops!;
  const trackBg = isLight ? '#d8dee9' : '#242934';
  const filledTickFg = '#e2e8f0';
  const emptyTickFg = isLight ? '#94a3b8' : '#475569';
  const thumbBg = '#f8fafc';
  const thumbFg = '#94a3b8';

  const thumbStart =
    activeIndex === 0
      ? 0
      : activeIndex === lastIndex
        ? Math.max(0, barWidth - 2)
        : Math.max(1, Math.min(barWidth - 2, Math.round((activeIndex / lastIndex) * (barWidth - 2))));

  const tickColumns = new Set<number>();
  for (let i = 0; i < options.length; i += 1) {
    const col =
      i === 0
        ? 1
        : i === lastIndex
          ? barWidth - 2
          : Math.round((i / lastIndex) * (barWidth - 2));
    tickColumns.add(col);
  }

  let bar = '';
  for (let x = 0; x < barWidth; x += 1) {
    if (x === thumbStart || x === thumbStart + 1) {
      bar += chalk.hex(thumbFg).bgHex(thumbBg)(x === thumbStart ? '▏' : '▕');
    } else if (x < thumbStart) {
      const t = thumbStart > 1 ? x / (thumbStart - 1) : 0.5;
      const bg = sampleGradient(stops, t);
      if (spec.cosmic) {
        const star = COSMIC_STAR_PATTERN.get(x % 45);
        bar += star ? chalk.hex('#f5e8ff').bgHex(bg)(star) : chalk.hex(bg).bgHex(bg)(' ');
      } else if (tickColumns.has(x)) {
        bar += chalk.hex(filledTickFg).bgHex(bg)('│');
      } else {
        bar += chalk.hex(bg).bgHex(bg)(' ');
      }
    } else if (tickColumns.has(x)) {
      bar += chalk.hex(emptyTickFg).bgHex(trackBg)('│');
    } else {
      bar += chalk.hex(trackBg).bgHex(trackBg)(' ');
    }
  }

  return [header, bar, styledLabels];
}
