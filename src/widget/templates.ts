import type { SvgTemplateDefinition, SvgTemplateState } from '@capgo/capacitor-widget-kit';
import type { WidgetSize } from './layout';

export interface StarterWidgetTemplate {
  key: string;
  name: string;
  emoji: string;
  color: string;
  description: string;
  size: WidgetSize;
  backgroundColor: string;
  definition: SvgTemplateDefinition;
  state: SvgTemplateState;
}

export const STARTER_WIDGETS: StarterWidgetTemplate[] = [
  {
    key: 'water-tracker',
    name: 'Water Tracker',
    emoji: '💧',
    color: '#0a84ff',
    description: 'Tap +1 or Reset right on your Home Screen.',
    size: 'small',
    backgroundColor: '#0a1929',
    state: { cups: 3, goal: 8 },
    definition: {
      id: 'starter-water-tracker',
      version: '1',
      actions: [
        {
          id: 'add-cup',
          eventName: 'water.add',
          label: '+1',
          patches: [{ op: 'increment', path: 'cups', amount: 1 }],
        },
        {
          id: 'reset-cups',
          eventName: 'water.reset',
          label: 'Reset',
          patches: [{ op: 'set', path: 'cups', value: 0 }],
        },
      ],
      layouts: {
        homeScreen: {
          width: 170,
          height: 170,
          hotspots: [
            { id: 'plus-one', actionId: 'add-cup', x: 14, y: 120, width: 78, height: 34, label: '+1 Cup', role: 'button' },
            { id: 'reset', actionId: 'reset-cups', x: 100, y: 120, width: 56, height: 34, label: 'Reset', role: 'button' },
          ],
          svg: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170" font-family="Helvetica Neue, sans-serif">
  <title>Water Tracker</title>
  <rect x="0" y="0" width="170" height="170" rx="26" fill="#0a1929" />
  <circle cx="144" cy="26" r="24" fill="#38bdf8" opacity="0.16" />
  <text x="16" y="30" fill="#7dd3fc" font-size="11" font-weight="700" letter-spacing="1">HYDRATION</text>
  <text x="16" y="76" fill="#ffffff" font-size="38" font-weight="700">{{state.cups}}</text>
  <text x="16" y="98" fill="#94a3b8" font-size="12" font-weight="500">of {{state.goal}} cups today</text>
  <rect x="14" y="120" width="78" height="34" rx="11" fill="#0ea5e9" />
  <text x="53" y="142" text-anchor="middle" fill="#ffffff" font-size="14" font-weight="700">+1 Cup</text>
  <rect x="100" y="120" width="56" height="34" rx="11" fill="#1e293b" />
  <text x="128" y="142" text-anchor="middle" fill="#cbd5e1" font-size="12" font-weight="600">Reset</text>
</svg>`.trim(),
        },
      },
    },
  },
  {
    key: 'scoreboard',
    name: 'Scoreboard',
    emoji: '🏓',
    color: '#ff9f0a',
    description: 'Track two scores side by side.',
    size: 'medium',
    backgroundColor: '#12141a',
    state: { me: 4, them: 2, labelA: 'ME', labelB: 'THEM' },
    definition: {
      id: 'starter-scoreboard',
      version: '1',
      actions: [
        {
          id: 'score-me',
          eventName: 'score.me',
          label: '+1 Me',
          patches: [{ op: 'increment', path: 'me', amount: 1 }],
        },
        {
          id: 'score-them',
          eventName: 'score.them',
          label: '+1 Them',
          patches: [{ op: 'increment', path: 'them', amount: 1 }],
        },
        {
          id: 'reset-score',
          eventName: 'score.reset',
          label: 'Reset',
          patches: [
            { op: 'set', path: 'me', value: 0 },
            { op: 'set', path: 'them', value: 0 },
          ],
        },
      ],
      layouts: {
        homeScreen: {
          width: 360,
          height: 170,
          hotspots: [
            { id: 'plus-me', actionId: 'score-me', x: 16, y: 120, width: 120, height: 34, label: '+1 Me', role: 'button' },
            { id: 'reset', actionId: 'reset-score', x: 146, y: 120, width: 68, height: 34, label: 'Reset', role: 'button' },
            { id: 'plus-them', actionId: 'score-them', x: 224, y: 120, width: 120, height: 34, label: '+1 Them', role: 'button' },
          ],
          svg: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 170" font-family="Helvetica Neue, sans-serif">
  <title>Scoreboard</title>
  <rect x="0" y="0" width="360" height="170" rx="26" fill="#12141a" />
  <rect x="16" y="16" width="156" height="94" rx="16" fill="#1c2029" />
  <rect x="188" y="16" width="156" height="94" rx="16" fill="#1c2029" />
  <text x="94" y="38" text-anchor="middle" fill="#38bdf8" font-size="11" font-weight="700" letter-spacing="1.2">{{state.labelA}}</text>
  <text x="94" y="92" text-anchor="middle" fill="#ffffff" font-size="44" font-weight="700">{{state.me}}</text>
  <text x="266" y="38" text-anchor="middle" fill="#fb923c" font-size="11" font-weight="700" letter-spacing="1.2">{{state.labelB}}</text>
  <text x="266" y="92" text-anchor="middle" fill="#ffffff" font-size="44" font-weight="700">{{state.them}}</text>
  <rect x="16" y="120" width="120" height="34" rx="11" fill="#0ea5e9" />
  <text x="76" y="142" text-anchor="middle" fill="#ffffff" font-size="13" font-weight="700">+1 Me</text>
  <rect x="146" y="120" width="68" height="34" rx="11" fill="#232833" />
  <text x="180" y="142" text-anchor="middle" fill="#cbd5e1" font-size="12" font-weight="600">Reset</text>
  <rect x="224" y="120" width="120" height="34" rx="11" fill="#f97316" />
  <text x="284" y="142" text-anchor="middle" fill="#ffffff" font-size="13" font-weight="700">+1 Them</text>
</svg>`.trim(),
        },
      },
    },
  },
  {
    key: 'focus-timer',
    name: 'Focus Timer',
    emoji: '⏱️',
    color: '#5e5ce6',
    description: '25-minute timer with Start/Pause and Reset.',
    size: 'medium',
    backgroundColor: '#13111c',
    state: { label: 'Deep Work' },
    definition: {
      id: 'starter-focus-timer',
      version: '1',
      timers: [{ id: 'focus', durationMs: 25 * 60 * 1000 }],
      actions: [
        {
          id: 'toggle-timer',
          eventName: 'timer.toggle',
          label: 'Start / Pause',
          timerMutations: [{ op: 'toggle', timerId: 'focus' }],
        },
        {
          id: 'reset-timer',
          eventName: 'timer.reset',
          label: 'Reset',
          timerMutations: [{ op: 'reset', timerId: 'focus' }],
        },
      ],
      layouts: {
        homeScreen: {
          width: 360,
          height: 170,
          hotspots: [
            { id: 'toggle', actionId: 'toggle-timer', x: 18, y: 118, width: 204, height: 36, label: 'Start or pause', role: 'button' },
            { id: 'reset', actionId: 'reset-timer', x: 232, y: 118, width: 110, height: 36, label: 'Reset', role: 'button' },
          ],
          svg: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 170" font-family="Helvetica Neue, sans-serif">
  <title>Focus Timer</title>
  <rect x="0" y="0" width="360" height="170" rx="26" fill="#13111c" />
  <text x="20" y="34" fill="#a78bfa" font-size="11" font-weight="700" letter-spacing="1.2">FOCUS SESSION</text>
  <text x="340" y="34" text-anchor="end" fill="#94a3b8" font-size="12" font-weight="600">{{timers.focus.status}}</text>
  <text x="20" y="88" fill="#ffffff" font-size="46" font-weight="700">{{timers.focus.remainingText}}</text>
  <text x="195" y="76" fill="#c4b5fd" font-size="14" font-weight="600">{{state.label}}</text>
  <rect x="20" y="98" width="320" height="6" rx="3" fill="#27223a" />
  <rect x="18" y="118" width="204" height="36" rx="12" fill="#6366f1" />
  <text x="120" y="141" text-anchor="middle" fill="#ffffff" font-size="13" font-weight="700">Start / Pause</text>
  <rect x="232" y="118" width="110" height="36" rx="12" fill="#231f33" />
  <text x="287" y="141" text-anchor="middle" fill="#cbd5e1" font-size="13" font-weight="600">Reset</text>
</svg>`.trim(),
        },
      },
    },
  },
  {
    key: 'mood-mode',
    name: 'Mood Mode',
    emoji: '🎛️',
    color: '#30d158',
    description: 'Cycle Focus, Break, and Deep Work frames.',
    size: 'medium',
    backgroundColor: '#11181c',
    state: { frame: 'focus' },
    definition: {
      id: 'starter-mood-mode',
      version: '1',
      actions: [
        {
          id: 'next-mode',
          eventName: 'mode.next',
          label: 'Next Mode',
          frameMutations: [{ op: 'next', path: 'frame', surface: 'homeScreen', wrap: true }],
        },
      ],
      layouts: {
        homeScreen: {
          width: 360,
          height: 170,
          frameIdPath: 'state.frame',
          defaultFrameId: 'focus',
          hotspots: [
            { id: 'cycle', actionId: 'next-mode', x: 226, y: 112, width: 116, height: 38, label: 'Next Mode', role: 'button' },
          ],
          frames: [
            {
              id: 'focus',
              svg: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 170" font-family="Helvetica Neue, sans-serif">
  <title>Mood Mode: Focus</title>
  <rect x="0" y="0" width="360" height="170" rx="26" fill="#0f1b24" />
  <circle cx="310" cy="40" r="36" fill="#38bdf8" opacity="0.16" />
  <text x="22" y="38" fill="#38bdf8" font-size="11" font-weight="700" letter-spacing="1.2">CURRENT MODE</text>
  <text x="22" y="82" fill="#ffffff" font-size="32" font-weight="700">Focus</text>
  <text x="22" y="106" fill="#94a3b8" font-size="13">Notifications muted · single task</text>
  <rect x="22" y="128" width="32" height="6" rx="3" fill="#38bdf8" />
  <rect x="60" y="128" width="16" height="6" rx="3" fill="#334155" />
  <rect x="82" y="128" width="16" height="6" rx="3" fill="#334155" />
  <rect x="226" y="112" width="116" height="38" rx="12" fill="#0ea5e9" />
  <text x="284" y="136" text-anchor="middle" fill="#ffffff" font-size="13" font-weight="700">Next Mode</text>
</svg>`.trim(),
            },
            {
              id: 'break',
              svg: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 170" font-family="Helvetica Neue, sans-serif">
  <title>Mood Mode: Break</title>
  <rect x="0" y="0" width="360" height="170" rx="26" fill="#102119" />
  <circle cx="310" cy="40" r="36" fill="#34d399" opacity="0.18" />
  <text x="22" y="38" fill="#34d399" font-size="11" font-weight="700" letter-spacing="1.2">CURRENT MODE</text>
  <text x="22" y="82" fill="#ffffff" font-size="32" font-weight="700">Break</text>
  <text x="22" y="106" fill="#94a3b8" font-size="13">Stretch, grab water, rest eyes</text>
  <rect x="22" y="128" width="16" height="6" rx="3" fill="#334155" />
  <rect x="44" y="128" width="32" height="6" rx="3" fill="#34d399" />
  <rect x="82" y="128" width="16" height="6" rx="3" fill="#334155" />
  <rect x="226" y="112" width="116" height="38" rx="12" fill="#10b981" />
  <text x="284" y="136" text-anchor="middle" fill="#ffffff" font-size="13" font-weight="700">Next Mode</text>
</svg>`.trim(),
            },
            {
              id: 'deep',
              svg: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 170" font-family="Helvetica Neue, sans-serif">
  <title>Mood Mode: Deep Work</title>
  <rect x="0" y="0" width="360" height="170" rx="26" fill="#1c1427" />
  <circle cx="310" cy="40" r="36" fill="#c084fc" opacity="0.18" />
  <text x="22" y="38" fill="#c084fc" font-size="11" font-weight="700" letter-spacing="1.2">CURRENT MODE</text>
  <text x="22" y="82" fill="#ffffff" font-size="32" font-weight="700">Deep Work</text>
  <text x="22" y="106" fill="#94a3b8" font-size="13">Heads-down sprint · no chat</text>
  <rect x="22" y="128" width="16" height="6" rx="3" fill="#334155" />
  <rect x="44" y="128" width="16" height="6" rx="3" fill="#334155" />
  <rect x="66" y="128" width="32" height="6" rx="3" fill="#a855f7" />
  <rect x="226" y="112" width="116" height="38" rx="12" fill="#9333ea" />
  <text x="284" y="136" text-anchor="middle" fill="#ffffff" font-size="13" font-weight="700">Next Mode</text>
</svg>`.trim(),
            },
          ],
        },
      },
    },
  },
];
