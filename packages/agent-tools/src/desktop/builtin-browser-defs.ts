import { Type, type Static, type TSchema } from '@sinclair/typebox';

import type { ToolDefinition } from '@mavis/agent-core/tools';

const BrowserTargetProps = {} as const;

const BrowserElementFocusProps = {
  ref: Type.Optional(
    Type.String({ description: 'Opaque element reference from the latest browser inspect/query.' }),
  ),
  selector: Type.Optional(
    Type.String({
      description:
        'Standard CSS selector for the target element. Playwright selectors such as :has-text() and text=, and XPath expressions, are unsupported. For visible-text reading use query kind="text"; for an exact item-to-actionable-ref lookup in a long or ambiguous rendered list use query kind="semantic". For actions prefer an opaque ref returned by inspect/query.',
    }),
  ),
  index: Type.Optional(
    Type.Integer({
      minimum: 0,
      description: 'Element index from browser_inspect / browser output.',
    }),
  ),
  frame: Type.Optional(
    Type.String({
      description: 'Opaque frame reference returned with the same inspected element.',
    }),
  ),
} as const;

const CompactBrowserElementFocusProps = {
  ref: BrowserElementFocusProps.ref,
  selector: BrowserElementFocusProps.selector,
  frame: BrowserElementFocusProps.frame,
} as const;

const BrowserFocusProps = {
  ...BrowserElementFocusProps,
  normalized_position: Type.Optional(
    Type.Object({
      x: Type.Number({
        minimum: 0,
        maximum: 1,
        description: 'Normalized x position, from 0 to 1.',
      }),
      y: Type.Number({
        minimum: 0,
        maximum: 1,
        description: 'Normalized y position, from 0 to 1.',
      }),
    }),
  ),
} as const;

const BrowserPositionProps = {
  position: Type.Optional(
    Type.Object({
      x: Type.Number({
        minimum: 0,
        description:
          'Absolute CSS-pixel x coordinate in the current main-frame viewport; must be less than its width.',
      }),
      y: Type.Number({
        minimum: 0,
        description:
          'Absolute CSS-pixel y coordinate in the current main-frame viewport; must be less than its height.',
      }),
    }),
  ),
} as const;

const CompactBrowserFocusProps = {
  ...CompactBrowserElementFocusProps,
  normalized_position: BrowserFocusProps.normalized_position,
} as const;

const BrowserPointerFocusProps = {
  ...BrowserFocusProps,
  ...BrowserPositionProps,
} as const;

const CompactBrowserPointerFocusProps = {
  ...CompactBrowserFocusProps,
  ...BrowserPositionProps,
} as const;

const BrowserEmptyInput = Type.Object({}, { additionalProperties: false });
const BrowserFocusInput = Type.Object(CompactBrowserPointerFocusProps, {
  additionalProperties: false,
});
const BrowserElementFocusInput = Type.Object(CompactBrowserElementFocusProps, {
  additionalProperties: false,
});
const BrowserClickInput = Type.Object(
  {
    ...CompactBrowserPointerFocusProps,
    button: Type.Optional(
      Type.Union([Type.Literal('left'), Type.Literal('right'), Type.Literal('middle')]),
    ),
    delay: Type.Optional(Type.Number({ minimum: 0, maximum: 5_000 })),
  },
  { additionalProperties: false },
);
const BrowserClickAndWaitForNavigationInput = Type.Object(
  {
    ...CompactBrowserPointerFocusProps,
    button: Type.Optional(
      Type.Union([Type.Literal('left'), Type.Literal('right'), Type.Literal('middle')]),
    ),
    delay: Type.Optional(Type.Number({ minimum: 0, maximum: 5_000 })),
    timeout: Type.Optional(
      Type.Number({
        minimum: 1,
        maximum: 60_000,
        description: 'Maximum time to wait for the resulting main-document navigation.',
      }),
    ),
  },
  { additionalProperties: false },
);
const BrowserFillInput = Type.Object(
  {
    ...CompactBrowserFocusProps,
    text: Type.String({ description: 'Text to enter after clearing the target.' }),
    delay: Type.Optional(Type.Number({ minimum: 0, maximum: 1_000 })),
  },
  { additionalProperties: false },
);
const BrowserTypeInput = Type.Object(
  {
    ...CompactBrowserFocusProps,
    text: Type.String({ description: 'Text to enter.' }),
    clear: Type.Optional(Type.Boolean({ description: 'Clear the target before entering text.' })),
    delay: Type.Optional(Type.Number({ minimum: 0, maximum: 1_000 })),
  },
  { additionalProperties: false },
);
const BrowserPasteInput = Type.Object(
  {
    ref: Type.String({
      minLength: 1,
      description: 'Opaque editable-element reference from the latest browser inspect/query.',
    }),
    frame: BrowserElementFocusProps.frame,
    text: Type.String({
      minLength: 1,
      description: 'Explicit non-empty plain text to paste into the selected target.',
    }),
    clear: Type.Optional(Type.Boolean({ description: 'Clear the target before pasting.' })),
  },
  { additionalProperties: false },
);
const BrowserWaitInput = Type.Union([
  Type.Object(
    {
      kind: Type.Literal('timeout'),
      timeout: Type.Number({ minimum: 0, maximum: 60_000 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('selector'),
      selector: Type.String(),
      state: Type.Optional(
        Type.Union([
          Type.Literal('attached'),
          Type.Literal('detached'),
          Type.Literal('visible'),
          Type.Literal('hidden'),
        ]),
      ),
      timeout: Type.Optional(Type.Number({ minimum: 0, maximum: 60_000 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('text'),
      text: Type.String(),
      timeout: Type.Optional(Type.Number({ minimum: 0, maximum: 60_000 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('url'),
      url: Type.String(),
      timeout: Type.Optional(Type.Number({ minimum: 0, maximum: 60_000 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('load'),
      timeout: Type.Optional(Type.Number({ minimum: 0, maximum: 60_000 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('network'),
      filter: Type.Optional(Type.String({ maxLength: 1_000 })),
      afterSequence: Type.Optional(Type.Integer({ minimum: 0 })),
      timeout: Type.Optional(Type.Number({ minimum: 0, maximum: 60_000 })),
    },
    { additionalProperties: false },
  ),
]);

const BrowserScreenshotInput = Type.Union([
  Type.Object(
    {
      scope: Type.Optional(Type.Union([Type.Literal('viewport'), Type.Literal('fullPage')])),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      scope: Type.Literal('clip'),
      clip: Type.Object(
        {
          x: Type.Number(),
          y: Type.Number(),
          width: Type.Number({ minimum: 1 }),
          height: Type.Number({ minimum: 1 }),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
]);

const BrowserInspectInput = Type.Object(
  {
    includeDom: Type.Optional(Type.Boolean()),
    snapshotId: Type.Optional(
      Type.String({
        minLength: 1,
        description: 'Continue paging the latest inspect snapshot returned by the browser.',
      }),
    ),
    offset: Type.Optional(
      Type.Integer({
        minimum: 0,
        description: 'Zero-based element offset within snapshotId. Requires snapshotId when > 0.',
      }),
    ),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 200,
        description: 'Maximum elements to return in this page. Defaults to 100.',
      }),
    ),
  },
  { additionalProperties: false },
);
const BrowserConsoleLevel = Type.Union([
  Type.Literal('debug'),
  Type.Literal('info'),
  Type.Literal('log'),
  Type.Literal('warn'),
  Type.Literal('warning'),
  Type.Literal('error'),
]);
const BrowserNetworkStatus = Type.Union([
  Type.Literal('pending'),
  Type.Literal('success'),
  Type.Literal('failed'),
  Type.Literal('2xx'),
  Type.Literal('3xx'),
  Type.Literal('4xx'),
  Type.Literal('5xx'),
]);
const BrowserNetworkResourceType = Type.Union([
  Type.Literal('document'),
  Type.Literal('stylesheet'),
  Type.Literal('image'),
  Type.Literal('media'),
  Type.Literal('font'),
  Type.Literal('script'),
  Type.Literal('xhr'),
  Type.Literal('fetch'),
  Type.Literal('eventsource'),
  Type.Literal('manifest'),
  Type.Literal('preflight'),
  Type.Literal('other'),
]);

// MiniMax constrained decoding treats nested string-literal unions as ordered
// alternatives and can repeatedly emit the first item even when its reasoning
// selected another value. Keep the exact action contracts below, but expose
// compact provider enums in the same flat shape already used by `action`.
const BrowserProviderQueryOrWaitKind = Type.String({
  enum: [
    'text',
    'semantic',
    'dom',
    'editable',
    'console',
    'network',
    'snapshot',
    'timeout',
    'selector',
    'url',
    'load',
  ],
  pattern: '^(?:text|semantic|dom|editable|console|network|snapshot|timeout|selector|url|load)$',
  description:
    'Required by query and wait. For normal query page reading choose text; use semantic with exact visible identity text to find the associated actionable opaque ref in a long or ambiguous rendered list, and use dom/editable/console/network only for their specific purposes. Never choose snapshot to search or recover a list: it remains a legacy compatibility mode, and new inspect pagination must use action="inspect" with snapshotId/offset. Wait uses timeout/selector/text/url/load.',
});
const BrowserProviderConsoleLevel = Type.String({
  enum: ['debug', 'info', 'log', 'warn', 'warning', 'error'],
  pattern: '^(?:debug|info|log|warn|warning|error)$',
});
const BrowserProviderNetworkStatus = Type.String({
  enum: ['pending', 'success', 'failed', '2xx', '3xx', '4xx', '5xx'],
  pattern: '^(?:pending|success|failed|2xx|3xx|4xx|5xx)$',
});
const BrowserProviderNetworkResourceType = Type.String({
  enum: [
    'document',
    'stylesheet',
    'image',
    'media',
    'font',
    'script',
    'xhr',
    'fetch',
    'eventsource',
    'manifest',
    'preflight',
    'other',
  ],
  pattern:
    '^(?:document|stylesheet|image|media|font|script|xhr|fetch|eventsource|manifest|preflight|other)$',
});
const BrowserProviderPointerButton = Type.String({
  enum: ['left', 'right', 'middle'],
  pattern: '^(?:left|right|middle)$',
});
const BrowserProviderModifier = Type.String({
  enum: ['Control', 'Shift', 'Alt', 'Meta'],
  pattern: '^(?:Control|Shift|Alt|Meta)$',
});
const BrowserProviderScrollDirection = Type.String({
  enum: ['up', 'down', 'left', 'right'],
  pattern: '^(?:up|down|left|right)$',
});
const BrowserProviderWaitState = Type.String({
  enum: ['attached', 'detached', 'visible', 'hidden'],
  pattern: '^(?:attached|detached|visible|hidden)$',
});
const BrowserProviderScreenshotScope = Type.String({
  enum: ['viewport', 'fullPage', 'clip'],
  pattern: '^(?:viewport|fullPage|clip)$',
});

const BrowserQueryInput = Type.Union([
  Type.Object(
    {
      kind: Type.Literal('text'),
      selector: Type.Optional(Type.String()),
      maxChars: Type.Optional(Type.Number({ minimum: 1, maximum: 50_000 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('semantic'),
      text: Type.String({
        minLength: 1,
        maxLength: 500,
        description:
          'Exact visible identifier or label fragment to match case-insensitively in the shared DOM/AX semantic tree. Returns the matching item context and actionable opaque refs without opening candidates.',
      }),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 50,
          description: 'Maximum matching semantic item contexts to return.',
        }),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('dom'),
      selector: Type.Optional(Type.String()),
      maxChars: Type.Optional(Type.Number({ minimum: 1, maximum: 50_000 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('snapshot', {
        description:
          'Legacy compatibility only. Start and page new actionable snapshots with inspect; preserve the returned snapshotId and offset instead of restarting or filtering this query.',
      }),
      snapshotId: Type.Optional(
        Type.String({
          minLength: 1,
          description: 'Snapshot to page when kind="snapshot".',
        }),
      ),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('editable'),
      snapshotId: Type.Optional(
        Type.String({
          minLength: 1,
          description: 'Continue paging the same editable-target snapshot.',
        }),
      ),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('console'),
      levels: Type.Optional(
        Type.Array(BrowserConsoleLevel, {
          minItems: 1,
          maxItems: 6,
          uniqueItems: true,
          description: 'Console levels to include. "warning" is accepted as an alias for "warn".',
        }),
      ),
      filter: Type.Optional(
        Type.String({
          maxLength: 1_000,
          description: 'Case-sensitive substring filter applied to the rendered log message.',
        }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 200,
          description: 'Maximum newest console and uncaught-exception entries to return.',
        }),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('network'),
      status: Type.Optional(
        Type.Array(BrowserNetworkStatus, {
          minItems: 1,
          maxItems: 7,
          uniqueItems: true,
          description: 'Request outcomes or HTTP status classes to include.',
        }),
      ),
      resourceTypes: Type.Optional(
        Type.Array(BrowserNetworkResourceType, {
          minItems: 1,
          maxItems: 12,
          uniqueItems: true,
          description: 'Browser resource categories to include.',
        }),
      ),
      filter: Type.Optional(
        Type.String({
          maxLength: 1_000,
          description: 'Case-sensitive substring filter applied to the sanitized request URL.',
        }),
      ),
      afterSequence: Type.Optional(
        Type.Integer({
          minimum: 0,
          description:
            'Return only requests observed after this sequence. Obtain the checkpoint from lastSequence in an earlier Network query.',
        }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 200,
          description: 'Maximum newest Network entries to return.',
        }),
      ),
    },
    { additionalProperties: false },
  ),
]);
const BrowserNavigateInput = Type.Object(
  {
    url: Type.String({
      description:
        'Destination URL accepted by the active Browser provider; follow its URL policy in the Browser tool description. Local files are not navigable: file:// and data: URLs are rejected — serve the file over a local http:// server (for example `python3 -m http.server`) and navigate to it.',
    }),
    replaceCurrentTab: Type.Optional(
      Type.Boolean({
        description:
          'Set true only when the user explicitly asked to replace or reuse the currently loaded Browser tab. Omit it for blank tabs and use open_tab to preserve a loaded page.',
      }),
    ),
  },
  { additionalProperties: false },
);
const BrowserTabIdField = Type.Integer({
  minimum: 0,
  description: 'Browser tab ID returned by list_tabs or open_tab.',
});
const BrowserTabRetentionField = Type.Union(
  [Type.Literal('carryover'), Type.Literal('deliverable')],
  {
    description:
      'deliverable: the live page itself is the user-facing result (a page the user asked to see or keep, or something created/submitted); it becomes the user\'s page. carryover: your work continues from this live page next turn; kept one turn, then listed as temporary again and closed at that turn\'s end unless marked again.',
  },
);
const BrowserOpenTabInput = Type.Object(
  {
    url: Type.String({
      minLength: 1,
      description:
        'Destination URL accepted by the active Browser provider, opened in a newly created Browser tab.',
    }),
    show: Type.Optional(
      Type.Boolean({
        description: 'Desktop FilePanel only: reveal the opened tab to the user.',
      }),
    ),
  },
  { additionalProperties: false },
);
const BrowserTabIdInput = Type.Object(
  {
    tabId: BrowserTabIdField,
  },
  { additionalProperties: false },
);
const BrowserMarkTabInput = Type.Object(
  {
    tabId: BrowserTabIdField,
    retention: BrowserTabRetentionField,
  },
  { additionalProperties: false },
);
const BrowserHandleJsDialogInput = Type.Object(
  {
    dialogId: Type.Optional(Type.String({ minLength: 1 })),
    action: Type.Optional(Type.Union([Type.Literal('accept'), Type.Literal('dismiss')])),
    accept: Type.Optional(Type.Boolean()),
    promptText: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
const BrowserDragInput = Type.Object(
  { source: BrowserFocusInput, target: BrowserFocusInput },
  { additionalProperties: false },
);
const BrowserPressKeyInput = Type.Object(
  {
    key: Type.String(),
    modifiers: Type.Optional(
      Type.Array(
        Type.Union([
          Type.Literal('Control'),
          Type.Literal('Shift'),
          Type.Literal('Alt'),
          Type.Literal('Meta'),
        ]),
        { maxItems: 4, uniqueItems: true },
      ),
    ),
  },
  { additionalProperties: false },
);
const BrowserSelectOptionInput = Type.Object(
  {
    ...CompactBrowserElementFocusProps,
    values: Type.Array(Type.String(), { minItems: 1, maxItems: 20 }),
  },
  { additionalProperties: false },
);
const BrowserScrollInput = Type.Object(
  {
    ...CompactBrowserFocusProps,
    direction: Type.Optional(
      Type.Union([
        Type.Literal('up'),
        Type.Literal('down'),
        Type.Literal('left'),
        Type.Literal('right'),
      ]),
    ),
    distance: Type.Optional(Type.Number({ minimum: 1, maximum: 100_000 })),
  },
  { additionalProperties: false },
);
const BrowserUploadFilesInput = Type.Object(
  {
    ...CompactBrowserElementFocusProps,
    paths: Type.Array(
      Type.String({
        minLength: 1,
        description:
          'Exact current-turn attachment path or active-workspace file path. local-runtime validates every path before Electron receives it.',
      }),
      { minItems: 1, maxItems: 20 },
    ),
    timeout: Type.Optional(Type.Number({ minimum: 1, maximum: 120_000 })),
  },
  { additionalProperties: false },
);

// Keep the provider-facing input as one concrete object. Exact action/input pairing
// remains a runtime concern below; exposing every contract as an object union makes
// empty alternatives indistinguishable to providers and models.
const BrowserProviderInput = Type.Object(
  {
    ...CompactBrowserPointerFocusProps,
    selector: Type.Optional(
      Type.String({
        description:
          'Standard CSS selector only. Playwright selectors such as :has-text() and text=, and XPath expressions, are unsupported. For query it is accepted only with kind="text"/"dom"; use kind="text" for visible-text lookup and kind="semantic" with input.text for exact item-to-ref lookup. For wait it is accepted only with kind="selector". For actions prefer an opaque ref returned by inspect/query.',
      }),
    ),
    includeDom: Type.Optional(Type.Boolean()),
    kind: Type.Optional(BrowserProviderQueryOrWaitKind),
    maxChars: Type.Optional(
      Type.Number({
        minimum: 1,
        maximum: 50_000,
        description: 'Maximum query characters; valid only for query kind="text"/"dom".',
      }),
    ),
    levels: Type.Optional(
      Type.Array(BrowserProviderConsoleLevel, {
        minItems: 1,
        maxItems: 6,
        uniqueItems: true,
        description: 'Console levels accepted only by query kind="console".',
      }),
    ),
    filter: Type.Optional(
      Type.String({
        maxLength: 1_000,
        description:
          'Console message or sanitized request URL substring accepted only by query kind="console"/"network".',
      }),
    ),
    status: Type.Optional(
      Type.Array(BrowserProviderNetworkStatus, {
        minItems: 1,
        maxItems: 7,
        uniqueItems: true,
        description: 'Request status filters accepted only by query kind="network".',
      }),
    ),
    resourceTypes: Type.Optional(
      Type.Array(BrowserProviderNetworkResourceType, {
        minItems: 1,
        maxItems: 12,
        uniqueItems: true,
        description: 'Resource type filters accepted only by query kind="network".',
      }),
    ),
    afterSequence: Type.Optional(
      Type.Integer({
        minimum: 0,
        description:
          'Network sequence checkpoint accepted only by query kind="network"; return entries with a larger sequence.',
      }),
    ),
    snapshotId: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          'Snapshot ID returned by inspect/query. Preserve it when continuing truncated inspect or editable-query results.',
      }),
    ),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 200,
        description:
          'Maximum entries for query kind="console"/"network"/"semantic", or elements for inspect/snapshot/editable pagination.',
      }),
    ),
    url: Type.Optional(
      Type.String({
        description:
          'Navigation URL or URL wait condition; follow the active Browser provider URL policy for navigation.',
      }),
    ),
    replaceCurrentTab: Type.Optional(
      Type.Boolean({
        description:
          'Valid only for navigate. Set true only when the user explicitly asked to replace or reuse the currently loaded Browser tab; otherwise use open_tab.',
      }),
    ),
    source: Type.Optional(BrowserFocusInput),
    target: Type.Optional(BrowserFocusInput),
    paths: Type.Optional(
      Type.Array(
        Type.String({
          minLength: 1,
          description:
            'Current-turn attachment paths or active-workspace file paths accepted only by upload_files.',
        }),
        { minItems: 1, maxItems: 20 },
      ),
    ),
    button: Type.Optional(BrowserProviderPointerButton),
    text: Type.Optional(
      Type.String({
        description:
          'Text to enter, wait for, or explicitly paste, or exact visible identity text for query kind="semantic".',
      }),
    ),
    clear: Type.Optional(
      Type.Boolean({
        description:
          'Clear the target before typing or pasting. Valid only for action="type" or action="paste"; fill always clears and rejects this field.',
      }),
    ),
    delay: Type.Optional(Type.Number({ minimum: 0, maximum: 5_000 })),
    key: Type.Optional(Type.String({ description: 'Keyboard key to press.' })),
    modifiers: Type.Optional(
      Type.Array(BrowserProviderModifier, { maxItems: 4, uniqueItems: true }),
    ),
    values: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 20 })),
    direction: Type.Optional(BrowserProviderScrollDirection),
    distance: Type.Optional(Type.Number({ minimum: 1, maximum: 100_000 })),
    state: Type.Optional(BrowserProviderWaitState),
    // Shared by wait/navigation (0..60s) and run_script (1..600s); the
    // runtime contract enforces the exact per-action bounds.
    timeout: Type.Optional(Type.Number({ minimum: 0, maximum: 600_000 })),
    tabId: Type.Optional(BrowserTabIdField),
    retention: Type.Optional(BrowserTabRetentionField),
    show: Type.Optional(Type.Boolean()),
    dialogId: Type.Optional(Type.String({ minLength: 1 })),
    accept: Type.Optional(Type.Boolean()),
    promptText: Type.Optional(Type.String()),
    scope: Type.Optional(BrowserProviderScreenshotScope),
    clip: Type.Optional(
      Type.Object(
        {
          x: Type.Number(),
          y: Type.Number(),
          width: Type.Number({ minimum: 1 }),
          height: Type.Number({ minimum: 1 }),
        },
        { additionalProperties: false },
      ),
    ),
    // run_script's input rides the same flat object: without these fields the
    // harness validation rejects every run_script call with "unknown field"
    // before the runtime contract (BrowserRunScriptInput) can accept it. The
    // exact-one-of code/path rule stays enforced by the runtime contract.
    code: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200_000,
        description:
          'run_script only: async function body with page, assert and console in scope. Exactly one of code or path.',
      }),
    ),
    path: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          'run_script only: Active-workspace .js file whose contents are the async function body. Exactly one of code or path.',
      }),
    ),
  },
  {
    additionalProperties: false,
    description:
      'Known Browser action fields. The runtime validates the exact fields required by the selected action.',
  },
);

const BrowserRunScriptTimeout = Type.Optional(
  Type.Number({
    minimum: 1_000,
    maximum: 120_000,
    description: 'Script budget in milliseconds; default 30000.',
  }),
);

export const BrowserRunScriptInput = Type.Union(
  [
    Type.Object(
      {
        code: Type.String({
          minLength: 1,
          maxLength: 200_000,
          description:
            'run_script only: async function body with page, assert and console in scope. Exactly one of code or path.',
        }),
        timeout: BrowserRunScriptTimeout,
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        path: Type.String({
          minLength: 1,
          description:
            'Active-workspace .js file whose contents are the async function body. Exactly one of code or path.',
        }),
        timeout: BrowserRunScriptTimeout,
      },
      { additionalProperties: false },
    ),
  ],
  {
    additionalProperties: false,
    description: 'Exactly one of code or path.',
  },
);

export const LOCAL_BROWSER_ACTION_INPUT_CONTRACTS = {
  inspect: { schema: BrowserInspectInput, optional: true },
  query: { schema: BrowserQueryInput, optional: false },
  navigate: { schema: BrowserNavigateInput, optional: false },
  open_tab: { schema: BrowserOpenTabInput, optional: false },
  list_tabs: { schema: BrowserEmptyInput, optional: true },
  select_tab: { schema: BrowserTabIdInput, optional: false },
  close_tab: { schema: BrowserTabIdInput, optional: false },
  mark_tab: { schema: BrowserMarkTabInput, optional: false },
  back: { schema: BrowserEmptyInput, optional: true },
  forward: { schema: BrowserEmptyInput, optional: true },
  reload: { schema: BrowserEmptyInput, optional: true },
  click: { schema: BrowserClickInput, optional: false },
  click_and_wait_for_navigation: {
    schema: BrowserClickAndWaitForNavigationInput,
    optional: false,
  },
  double_click: { schema: BrowserClickInput, optional: false },
  triple_click: { schema: BrowserClickInput, optional: false },
  drag: { schema: BrowserDragInput, optional: false },
  hover: { schema: BrowserFocusInput, optional: false },
  fill: { schema: BrowserFillInput, optional: false },
  type: { schema: BrowserTypeInput, optional: false },
  paste: { schema: BrowserPasteInput, optional: false },
  press_key: { schema: BrowserPressKeyInput, optional: false },
  check: { schema: BrowserElementFocusInput, optional: false },
  uncheck: { schema: BrowserElementFocusInput, optional: false },
  select_option: { schema: BrowserSelectOptionInput, optional: false },
  scroll: { schema: BrowserScrollInput, optional: false },
  wait: { schema: BrowserWaitInput, optional: false },
  screenshot: { schema: BrowserScreenshotInput, optional: true },
  upload_files: { schema: BrowserUploadFilesInput, optional: false },
  run_script: { schema: BrowserRunScriptInput, optional: false },
  get_js_dialog: { schema: BrowserEmptyInput, optional: true },
  handle_js_dialog: { schema: BrowserHandleJsDialogInput, optional: false },
} as const satisfies Record<string, { schema: TSchema; optional: boolean }>;

export const LOCAL_BROWSER_ACTION_NAMES = [
  'inspect',
  'query',
  'navigate',
  'open_tab',
  'list_tabs',
  'select_tab',
  'close_tab',
  'mark_tab',
  'back',
  'forward',
  'reload',
  'click',
  'click_and_wait_for_navigation',
  'double_click',
  'triple_click',
  'drag',
  'hover',
  'fill',
  'type',
  'paste',
  'press_key',
  'check',
  'uncheck',
  'select_option',
  'scroll',
  'wait',
  'screenshot',
  'upload_files',
  'run_script',
  'get_js_dialog',
  'handle_js_dialog',
] as const;

const BrowserActionName = Type.String({
  enum: [...LOCAL_BROWSER_ACTION_NAMES],
  pattern: `^(?:${LOCAL_BROWSER_ACTION_NAMES.join('|')})$`,
});

const BROWSER_POST_ACTION_VISUAL_GUIDANCE =
  'Selected navigation and interaction results may include `visualObservation.available: true` plus one compressed image, with at most four automatic images per turn. Inspect that image before another read, and do not call `screenshot` solely to repeat visual evidence that already answers the next question. The image is supplemental evidence only: it does not change the action success, authorize a sensitive action, or make an unverified click runtime-verified. Native input and textarea writes normally skip automatic visuals because their structured effect verification is cheaper. ';

export const LocalBrowserToolDef = {
  name: 'browser',
  executionMode: 'sequential',
  description: [
    'HARD PREREQUISITE: SESSION-SCOPED. Before the first Browser action in a session, load `control-in-app-browser` with the `skill` tool as the only tool call in that assistant step and wait for its complete result. If a system reminder explicitly says that the complete Browser Skill was already loaded for this session, the prerequisite remains satisfied and you must not reload it solely to use Browser. Context compaction invalidates that receipt; if Browser returns `SKILL_REQUIRED`, reload the complete Skill once before retrying. Never probe Browser before either condition is satisfied. The Browser rejects an unprepared call with `SKILL_REQUIRED`. Operate the Browser provider attached to the current chat session. Electron presents it in the right-side FilePanel; native headless Chrome uses an isolated profile without a visible panel. Terms such as "in-app browser", "embedded browser", "right-side browser", "current browser", "browser use", "内置浏览器", "右侧浏览器", and "当前浏览器" all mean this same session-scoped browser, not a separate remote browser. For a linked resource without explicit Browser intent, do not call this tool first: check available skills for an applicable purpose-built connector, API, or CLI, and when `tool_search` is available query deferred integration tools too. Earlier Browser use or an open Browser tab is context, not a reason to make later semantic work Browser-first. Use this tool for that operation only when the user explicitly selected this Browser, no applicable non-Browser path exists, that path cannot access the resource or perform the requested operation, or UI work remains. For a single Browser workflow, do not create or update a `todowrite` list only to mirror Browser progress; Browser tool calls already expose that progress. When the user says a page is already or currently open in this Browser, inspect that existing page first; do not navigate or reload it merely because the request also mentions its URL or domain. Choose between `navigate` and `open_tab` according to the active Browser provider guidance appended to this tool. When the user explicitly requests a new tab, asks to preserve the current page, or uses cues such as new tab, another tab, 继续打开, 再打开, 另开, or 新开, use `open_tab` whenever the active provider exposes it. Do not inspect solely to choose between `navigate` and `open_tab`; use the Browser state already present in the conversation or tool result. When the user refers to a page, link, or content already open there after Browser is selected, call `inspect` first to read its URL, title, and page state; do not ask them to provide the link or screenshot again. Call one Browser action at a time and wait for its result; Browser calls are stateful and must not be parallel. If any Browser result contains `safety.requiredNextTool` and that named tool is available, the very next assistant action MUST be exactly one actual call to that tool: emit no prose and call no other tool first. For `ask_user`, let the user take over the same Browser tab only when the active provider exposes a visible interactive surface; a headless provider must stop and report that interactive authentication is required; never request a password, verification code, or other secret in chat. Set `action` to exactly one supported enum value and never include quotes, XML, Markdown, or other markup in the action name. Put every action argument inside `input`; for example, fill is exactly `{ "action": "fill", "input": { "ref": "<opaque-ref>", "text": "<text>" } }`. A `screenshot` image is model-visible inspection evidence and is not shown to the user by default. Do not proactively claim it was sent, shared, shown, or attached, and do not emit delivery markup unless the user explicitly asks to see or receive that screenshot. When explicitly asked, emit `userDelivery.mediaMarkup` exactly once only if `userDelivery.available` is true. Never expose Base64 or a data URL, and never fabricate a path or markup when delivery is unavailable. Once inspect, query, or an action result contains the requested fact, result, or evidence, stop reading and answer or continue to the next required operation; do not chain inspect, query, DOM reads, or screenshot after sufficient evidence is already available. If inspect already lists the complete available options and none matches the user\'s intent, do not call screenshot, query, or inspect again; stop and ask the user. When a click is expected to navigate the main document, use `click_and_wait_for_navigation` so navigation listeners are registered before the click; keep ordinary non-navigation interactions on `click`. An ordinary `click` result proves only that input was dispatched; the requested page effect is not verified. Use `inspect`, `query`, or `screenshot` after it and confirm the expected state before claiming that the click achieved the user\'s goal. `upload_files` uses `input: { ref, paths }` with the opaque upload ref and exact current-turn attachment or active-workspace file paths; do not wrap them in a target object. `upload_files` is the only file validation call for this workflow; do not preflight with shell/read/stat/test/ls. Final publish, send, delete, purchase, or other externally visible actions require explicit user confirmation immediately before the action; broad initial requests or vague continuation messages do not count. Do not create a reminder, automation, scheduled task, background monitor, or follow-up merely to wait for confirmation. To read page text or DOM, use query with an explicit input.kind. Query `selector` is supported only for `text` and `dom`; `snapshot` and `editable` reject it. Reuse opaque element refs only for the snapshot that returned them. Continue truncated inspect results with action `inspect`, and truncated editable-query results with action `query`; in both cases preserve the returned snapshotId and nextOffset inside input. Arbitrary JavaScript execution is not available outside `run_script`: when the active provider exposes `run_script`, page JavaScript runs only through its `page.evaluate`; otherwise it is not available at all. Never simulate JavaScript execution through another tool. ',
    "When the active provider exposes `run_script`, use it for input the single-step actions cannot express: holding keys (game movement), modifier+mouse combinations, timed or repeated sequences, and checks that read page state before deciding where to act. The script body runs in an isolated worker with no Node, filesystem or network APIs against the current tab; page.keyboard/page.mouse send real input, every held key and mouse button is released when the script ends, fails, times out or is cancelled, and refs from earlier inspect calls are invalidated afterwards. page.evaluate runs JavaScript inside the page with its full capabilities (including fetch with the page cookies) and is reported per call site in `pageEvaluate`; do not use it to set the state you are trying to verify. Script screenshots (at most four, plus one on failure) are returned as images. Prefer single-step actions for ordinary form and link interaction. ",
    'When the active provider exposes `paste`, it accepts only an opaque `ref`, non-empty plain `text`, and optional `frame` or `clear`; it never reads the host operating-system clipboard. ',
    'Page-changing actions run only on the one tab currently under Agent control in this turn; reading actions may use any tab. A new turn starts with no controlled tab. Use `list_tabs` to see open tabs, `select_tab { tabId }` to take control of an existing tab, `open_tab { url }` to open a new controlled tab, `close_tab { tabId }` to close an unneeded tab, and `mark_tab { tabId, retention }` (`"carryover"` or `"deliverable"`) when an Agent-opened page must survive turn end. ',
    "Query kind `console` is available by default whenever this Browser tool is present; it needs no developer mode or experimental flag. Use it only for the active tab's current top-level page-load console and uncaught-exception diagnosis. Results are bounded, per-tab, reset on top-level navigation, redact URL query/fragment and common credential-shaped values, and accept optional `levels`, message `filter`, and `limit` fields to reduce unrelated tool output. ",
    "Query kind `network` is available by default whenever this Browser tool is present; it needs no developer mode or experimental flag. Use it for the active tab's current top-level page-load request diagnosis. Results are bounded, per-tab, reset on top-level navigation, omit headers, bodies, cookies, and URL query/fragment/credentials, and accept optional `status`, `resourceTypes`, sanitized-URL `filter`, `afterSequence`, and `limit`. `lastSequence` is a temporal checkpoint: entries returned with `afterSequence` were observed later, which does not by itself prove that an action caused them. ",
    BROWSER_POST_ACTION_VISUAL_GUIDANCE,
  ].join(''),
  schema: Type.Object(
    {
      action: BrowserActionName,
      input: Type.Optional(BrowserProviderInput),
    },
    {
      additionalProperties: false,
      description:
        "Choose one Browser action and provide only that action's input fields. Query requires input.kind; inspect, back, forward, reload, and screenshot may omit input.",
    },
  ),
} as const satisfies ToolDefinition;
export type LocalBrowserToolInput = Static<typeof LocalBrowserToolDef.schema>;

export const LocalBrowserInspectToolDef = {
  name: 'browser_inspect',
  executionMode: 'sequential',
  description: 'Inspect the active session-scoped Browser tab and return page state.',
  schema: Type.Object({
    ...BrowserTargetProps,
    includeDom: Type.Optional(Type.Boolean({ description: 'Whether to include DOM details.' })),
  }),
} as const satisfies ToolDefinition;
export type LocalBrowserInspectToolInput = Static<typeof LocalBrowserInspectToolDef.schema>;

export const LocalBrowserNavigateToolDef = {
  name: 'browser_navigate',
  executionMode: 'sequential',
  description: 'Navigate the active session-scoped Browser tab to a URL.',
  schema: Type.Object({
    ...BrowserTargetProps,
    url: Type.String({ description: 'URL to open in the embedded browser.' }),
    replaceCurrentTab: Type.Optional(
      Type.Boolean({
        description:
          'Set true only when the user explicitly asked to replace or reuse the currently loaded Browser tab.',
      }),
    ),
  }),
} as const satisfies ToolDefinition;
export type LocalBrowserNavigateToolInput = Static<typeof LocalBrowserNavigateToolDef.schema>;

export const LocalBrowserClickToolDef = {
  name: 'browser_click',
  executionMode: 'sequential',
  description:
    'Click an element center or an explicit viewport position in the active session-scoped Browser.',
  schema: Type.Object({
    ...BrowserTargetProps,
    ...BrowserPointerFocusProps,
    button: Type.Optional(
      Type.Union([Type.Literal('left'), Type.Literal('right'), Type.Literal('middle')]),
    ),
    click_count: Type.Optional(Type.Number({ minimum: 1, maximum: 3 })),
    delay: Type.Optional(Type.Number({ minimum: 0, maximum: 5_000 })),
  }),
} as const satisfies ToolDefinition;
export type LocalBrowserClickToolInput = Static<typeof LocalBrowserClickToolDef.schema>;

export const LocalBrowserRunScriptToolDef = {
  name: 'browser_run_script',
  executionMode: 'sequential',
  description:
    'Run a scripted input scenario against the active session-scoped Browser tab. The script body runs in an isolated worker with no Node, filesystem or network APIs; page.keyboard/page.mouse send real input, every held key and mouse button is released when the script ends, fails, times out or is cancelled, and refs from earlier inspect calls are invalidated afterwards. page.evaluate runs JavaScript inside the page with its full capabilities and is reported per call site; do not use it to set the state you are trying to verify. Script screenshots (at most four, plus one on failure) are returned as images. Prefer single-step actions for ordinary form and link interaction.',
  schema: BrowserRunScriptInput,
} as const satisfies ToolDefinition;
export type LocalBrowserRunScriptToolInput = Static<typeof LocalBrowserRunScriptToolDef.schema>;

export const LocalBrowserTypeToolDef = {
  name: 'browser_type',
  executionMode: 'sequential',
  description:
    'Type text into the focused or selected target in the active session-scoped Browser.',
  schema: Type.Object({
    ...BrowserTargetProps,
    ...BrowserFocusProps,
    text: Type.String({ description: 'Text to type.' }),
    clear: Type.Optional(Type.Boolean({ description: 'Clear the target before typing.' })),
    delay: Type.Optional(Type.Number({ minimum: 0, maximum: 1_000 })),
  }),
} as const satisfies ToolDefinition;
export type LocalBrowserTypeToolInput = Static<typeof LocalBrowserTypeToolDef.schema>;

export const LocalBrowserPressKeyToolDef = {
  name: 'browser_press_key',
  executionMode: 'sequential',
  description: 'Press a key in the active session-scoped Browser.',
  schema: Type.Object({
    ...BrowserTargetProps,
    key: Type.String({ description: 'Key to press, for example Enter, Escape, A, or Backspace.' }),
    modifiers: Type.Optional(
      Type.Array(Type.String(), {
        description: 'Optional modifiers such as Meta, Control, Shift.',
      }),
    ),
  }),
} as const satisfies ToolDefinition;
export type LocalBrowserPressKeyToolInput = Static<typeof LocalBrowserPressKeyToolDef.schema>;

export const LocalBrowserScrollToolDef = {
  name: 'browser_scroll',
  executionMode: 'sequential',
  description:
    'Scroll the active session-scoped Browser tab and report whether the resolved scroll owner actually moved or was already at its boundary.',
  schema: Type.Object({
    ...BrowserTargetProps,
    direction: Type.Optional(
      Type.Union(
        [Type.Literal('up'), Type.Literal('down'), Type.Literal('left'), Type.Literal('right')],
        { description: 'Scroll direction.' },
      ),
    ),
    distance: Type.Optional(Type.Number({ description: 'Scroll distance in pixels.' })),
  }),
} as const satisfies ToolDefinition;
export type LocalBrowserScrollToolInput = Static<typeof LocalBrowserScrollToolDef.schema>;

export const LocalBrowserHoverToolDef = {
  name: 'browser_hover',
  executionMode: 'sequential',
  description:
    'Hover an element center or an explicit viewport position in the active session-scoped Browser. For an inspected ref, the result may recover a semantic name from newly visible tooltip content.',
  schema: Type.Object({
    ...BrowserTargetProps,
    ...BrowserPointerFocusProps,
  }),
} as const satisfies ToolDefinition;
export type LocalBrowserHoverToolInput = Static<typeof LocalBrowserHoverToolDef.schema>;

export const LocalBrowserWaitForToolDef = {
  name: 'browser_wait_for',
  executionMode: 'sequential',
  description: 'Wait for time, text, or selector state in the active session-scoped Browser.',
  schema: Type.Object({
    ...BrowserTargetProps,
    selector: Type.Optional(Type.String({ description: 'CSS selector to wait for.' })),
    text: Type.Optional(Type.String({ description: 'Text to wait for.' })),
    state: Type.Optional(
      Type.Union([
        Type.Literal('attached'),
        Type.Literal('detached'),
        Type.Literal('visible'),
        Type.Literal('hidden'),
      ]),
    ),
    timeout: Type.Optional(Type.Number({ description: 'Timeout in milliseconds.' })),
  }),
} as const satisfies ToolDefinition;
export type LocalBrowserWaitForToolInput = Static<typeof LocalBrowserWaitForToolDef.schema>;

export const LocalBrowserGetDomToolDef = {
  name: 'browser_get_dom',
  executionMode: 'sequential',
  description: 'Read DOM metadata from the active session-scoped Browser tab.',
  schema: Type.Object({
    ...BrowserTargetProps,
    selector: Type.Optional(Type.String({ description: 'Optional CSS selector to inspect.' })),
  }),
} as const satisfies ToolDefinition;
export type LocalBrowserGetDomToolInput = Static<typeof LocalBrowserGetDomToolDef.schema>;

export const LocalBrowserScreenshotToolDef = {
  name: 'browser_screenshot',
  executionMode: 'sequential',
  description:
    'Capture a screenshot from the active session-scoped Browser tab as model-visible inspection evidence that is not shown to the user by default. Do not proactively claim it was sent, shared, shown, or attached, and do not emit delivery markup unless the user explicitly asks to see or receive that screenshot. When explicitly asked, emit `userDelivery.mediaMarkup` exactly once only if `userDelivery.available` is true. Never expose Base64 or a data URL, and never fabricate a path or markup when delivery is unavailable.',
  schema: Type.Object({
    ...BrowserTargetProps,
    scope: Type.Optional(
      Type.Union([Type.Literal('viewport'), Type.Literal('fullPage'), Type.Literal('clip')]),
    ),
    clip: Type.Optional(
      Type.Object({
        x: Type.Number(),
        y: Type.Number(),
        width: Type.Number({ minimum: 1 }),
        height: Type.Number({ minimum: 1 }),
      }),
    ),
  }),
} as const satisfies ToolDefinition;
export type LocalBrowserScreenshotToolInput = Static<typeof LocalBrowserScreenshotToolDef.schema>;

export const LocalBrowserPasteToolDef = {
  name: 'browser_paste',
  executionMode: 'sequential',
  description: 'Paste plain text or HTML into the focused or selected browser target.',
  schema: Type.Object({
    ...BrowserTargetProps,
    ...BrowserFocusProps,
    text: Type.Optional(Type.String({ description: 'Plain text to paste.' })),
    html: Type.Optional(Type.String({ description: 'HTML content to paste.' })),
    clear: Type.Optional(Type.Boolean({ description: 'Clear the target before pasting.' })),
    waitMs: Type.Optional(Type.Number({ description: 'Post-paste wait time in milliseconds.' })),
  }),
} as const satisfies ToolDefinition;
export type LocalBrowserPasteToolInput = Static<typeof LocalBrowserPasteToolDef.schema>;

export const LocalBrowserVerifyTextToolDef = {
  name: 'browser_verify_text',
  executionMode: 'sequential',
  description: 'Verify that text is present in the active session-scoped Browser tab.',
  schema: Type.Object({
    ...BrowserTargetProps,
    selector: Type.Optional(Type.String({ description: 'Optional root CSS selector.' })),
    text: Type.Optional(Type.String({ description: 'Text to verify.' })),
    texts: Type.Optional(Type.Array(Type.String(), { description: 'Texts to verify.' })),
    exact: Type.Optional(Type.Boolean({ description: 'Require exact text match.' })),
    caseSensitive: Type.Optional(Type.Boolean({ description: 'Use case-sensitive matching.' })),
  }),
} as const satisfies ToolDefinition;
export type LocalBrowserVerifyTextToolInput = Static<typeof LocalBrowserVerifyTextToolDef.schema>;

export const BROWSER_PROGRAM_DEFAULT_TIMEOUT_MS = 120_000;
export const BROWSER_PROGRAM_MAX_TIMEOUT_MS = 600_000;
export const BROWSER_PROGRAM_MAX_OPS = 500;

export const BROWSER_PROGRAM_DECLARATIONS = `declare const browser: { page(): Promise<Page>; tabs(): Promise<Array<Page & { current: boolean; info: TabInfo }>>; panel(): Promise<{ visible: boolean; visibleTabId: number | null }>; newPage(url: string, o?: { show?: boolean }): Promise<Page>; errors: {...} }; // page(): the page you control, else the page reads use (a blank page you control when the session has none); newPage moves control to the new page, { show: true } also shows it to the user (as page.show()); panel(): whether the user sees this chat's Browser and which page it shows
type TabInfo = { url: string; title: string; kind: "web" | "miniapp"; owner?: "agent" | "user"; retention?: "temporary" | "carryover" | "deliverable"; current: boolean; visible: boolean; asleep: boolean; takenOverLastTurn: boolean }; // the list_tabs row when tabs() read it; null on pages from page() or newPage(); visible: the user is looking at it
declare let state: any; // JSON kept across this session's programs (at most 256 KiB, released after 10 idle minutes); pages and locators can be stored in it
declare function sleep(ms: number): Promise<void>; setTimeout/clearTimeout too (at most 30000 ms each); Browser program only, not outer run_code; prefer a waitFor
// browser/state and these timers exist only in input.code. Use outer run_code for tools, supported imports and store/load when available; return JSON between the two programs.
// Errors: BrowserError, LocatorNotFound, LocatorAmbiguous, NotActionable, TimeoutError, WriteOutcomeUnknown, UnverifiedWriteRetry, PageLoading, JsDialogActive (globals, with .code, .message, .recovery)
type TextMatch = string | RegExp; // a string matches a case-insensitive substring unless { exact: true }
type Wait = { timeout?: number }; // ms; default 5000 for actions and reads, 30000 for navigation and waits
interface Page {
  goto(url: string, o?: Wait & { waitUntil?: "load" | "domcontentloaded" }): Promise<{ url: string; title: string }>; goBack(o?: Wait): Promise<unknown>; reload(o?: Wait): Promise<unknown>;
  url(): Promise<string>; title(): Promise<string>; content(): Promise<string>; // await url() and title(), unlike Playwright: (await page.url()).includes("/cart"); content: the page's sanitized HTML, as outerHTML
  close(): Promise<void>; bringToFront(): Promise<void>; keep(o?: { deliverable?: boolean }): Promise<{ tabId: number; retention: "carryover" | "deliverable" }>; show(): Promise<{ shown: boolean; pending?: true; panelVisible: boolean; notice?: string }>; // close releases control; bringToFront takes control of this page (needed before writing the user's page; your own pages need none); keep: this page stays open for the next turn (your work continues here), or for the user with deliverable (the page is the result); show: puts this page in front of the user (show_tab), pending when they are in another chat; showing changes neither control nor what closes at turn end
  getByRole(role: string, o?: { name?: TextMatch; exact?: boolean }): Locator; getByText(t: TextMatch, o?: { exact?: boolean }): Locator; getByLabel(t: TextMatch, o?: { exact?: boolean }): Locator; getByPlaceholder(t: TextMatch, o?: { exact?: boolean }): Locator; getByTestId(id: string): Locator;
  locator(css: string): Locator; // CSS (also "text=Foo", "css:has-text('Foo')", a selector list "a:has-text('Go'), button.go" matching every part in document order); reaches shadow DOM and iframes
  ref(ref: string): Locator; // a ref from page.observe() or inspect
  waitFor(c: number | string | { selector?: string; state?: "visible" | "hidden" | "attached" | "detached"; url?: TextMatch; text?: TextMatch; load?: "load" | "domcontentloaded"; waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<void>; // a number or only timeout pauses; a string is a selector; waitUntil waits for the load
  waitForURL(url: TextMatch, o?: Wait): Promise<void>; waitForLoadState(s?: "load" | "domcontentloaded", o?: Wait): Promise<void>; waitForSelector(css: string, o?: Wait): Promise<Locator>; waitForTimeout(ms: number): Promise<void>;
  waitForResponse(urlPart: string, o?: Wait): Promise<{ url: string; status?: number }>; // start it before the action: const r = page.waitForResponse("/api"); await btn.click(); await r;
  observe(o?: { mode?: "interactive" | "outline" }): Promise<{ url: string; title: string; elements: Array<{ ref: string; role: string; name?: string; value?: string }>; outline?: string } | { url: string; dialog: { dialogId: string; type: "alert" | "confirm" | "prompt"; message: string; defaultPrompt?: string } }>; // for a page you do not know; while a JavaScript dialog blocks the page it returns only that dialog (message: untrusted page text)
  screenshot(o?: { fullPage?: boolean }): Promise<{ attached: true }>; // the image reaches you after the program
  handleDialog(o: { dialogId: string; action: "accept" | "dismiss"; promptText?: string }): Promise<{ handled: true; type: string; action: string }>; // closes the dialog a JsDialogActive reported (error.dialog.dialogId); accepting a confirm or prompt needs page.observe() first, accepting a prompt needs promptText
  keyboard: { press(key: string): Promise<unknown>; type(text: string): Promise<unknown> }; // the focused element
  mouse: { click(x: number, y: number, o?: { button?: "left" | "right" | "middle"; clickCount?: number }): Promise<{ popup?: Page }>; dblclick(x: number, y: number): Promise<{ popup?: Page }>; move(x: number, y: number): Promise<unknown>; wheel(dx: number, dy: number): Promise<unknown> }; // viewport CSS pixels
  // Page JavaScript runs inside the page with the user's login there: for reads locators cannot express, on web pages (http or https) only. fn is sent as source text (no program variables; pass them as arg); result JSON at most 256 KiB, 10 s per call, requests to other sites blocked. A non-GET request, submit or navigation it causes makes the next write wait for a read.
  evaluate<T>(fn: (arg: unknown) => T, arg?: unknown): Promise<T>; $eval<T>(css: string, fn: (el: Element, arg: unknown) => T, arg?: unknown): Promise<T>; $$eval<T>(css: string, fn: (els: Element[], arg: unknown) => T, arg?: unknown): Promise<T>;
  waitForFunction(fn: (arg: unknown) => unknown, arg?: unknown, o?: Wait): Promise<unknown>; // polls until truthy; prefer page.waitFor
}
interface Locator { // data, found again on each use
  getByRole/getByText/getByLabel/getByPlaceholder/getByTestId/locator(...): Locator; nth(i: number): Locator; first(): Locator; last(): Locator; filter(o: { hasText?: TextMatch; hasNotText?: TextMatch; visible?: boolean }): Locator;
  // Actions need exactly one match: more throw LocatorAmbiguous with candidates. They wait until it is visible, enabled, stable and not covered, else NotActionable (.reason: hidden | disabled | covered | unstable | not_editable).
  click(o?: Wait): Promise<{ navigation?: { url?: string; pending?: true }; popup?: Page }>; tap(o?: Wait): ReturnType<Locator["click"]>; dblclick(o?: Wait): Promise<unknown>; hover(o?: Wait): Promise<unknown>;
  fill(value: string, o?: Wait): Promise<unknown>; // replaces the content and reads it back
  type(text: string, o?: Wait): Promise<unknown>; press(key: string, o?: Wait): Promise<unknown>; check(o?: Wait): Promise<unknown>; uncheck(o?: Wait): Promise<unknown>; selectOption(v: string | string[] | { label: string }, o?: Wait): Promise<unknown>;
  // Reads wait for the element and throw LocatorNotFound; count/isVisible/isEnabled/isChecked answer at once (false when missing).
  textContent(o?: Wait): Promise<string>; innerText(o?: Wait): Promise<string>; inputValue(o?: Wait): Promise<string>; getAttribute(name: string, o?: Wait): Promise<string | null>; innerHTML(o?: Wait): Promise<string>; outerHTML(o?: Wait): Promise<string>; // sanitized HTML (no scripts, styles, comments, hidden parts or handlers), cut at 20 KB
  count(): Promise<number>; isVisible(): Promise<boolean>; isEnabled(): Promise<boolean>; isChecked(): Promise<boolean>; allTextContents(): Promise<string[]>; allInnerTexts(): Promise<string[]>;
  all(): Promise<Locator[]>; // one operation; textContent/innerText/getAttribute/inputValue/isVisible on its locators (and on list.nth(i) after its first read) cost none until the next write, navigation or wait
  readAll(fields: Record<string, string>, o?: { limit?: number }): Promise<Record<string, string | null>[]>; // one record per match in ONE operation; a field is "css" (its text), "css@attr", "@attr", "@html" (inner HTML), "text" or "value"
  rows(o?: { fields?: Record<string, string>; limit?: number }): Promise<any[]>; // page.locator("table tbody tr").rows(): the cells of every row
  evaluate<T>(fn: (el: Element, arg: unknown) => T, arg?: unknown): Promise<T>; evaluateAll<T>(fn: (els: Element[], arg: unknown) => T, arg?: unknown): Promise<T>; // page JavaScript on the element(s), as page.evaluate
  waitFor(o?: Wait & { state?: "visible" | "hidden" | "attached" | "detached" }): Promise<void>;
}`;

export const BROWSER_PROGRAM_EXAMPLES = `// 1. List, pages, summary: every row of every page, one conclusion back.
const page = await browser.page();
await page.goto("https://shop.example/admin/orders");
const orders = [];
for (;;) {
  orders.push(...await page.locator("table.orders tbody tr").readAll({ id: "td:nth-child(1)", status: "td:nth-child(5)", total: "td:nth-child(6)" }));
  const next = page.getByRole("link", { name: "Next" });
  if (!(await next.isVisible())) break;
  await next.click();
  await page.waitForLoadState();
}
const canceled = orders.filter((o) => o.status === "Canceled");
return { orders: orders.length, canceled: canceled.length, ids: canceled.slice(0, 50).map((o) => o.id) };

// 2. Form: fill, submit, read back what the site saved.
const page = await browser.page();
await page.goto("https://site.example/profile");
await page.getByLabel("Display name").fill("Ada Lovelace");
await page.getByLabel("Country").selectOption({ label: "United Kingdom" });
await page.getByLabel("Subscribe").check();
await page.getByRole("button", { name: "Save", exact: true }).click();
await page.waitFor({ text: "Profile saved", timeout: 15000 });
await page.reload();
return { saved: await page.getByLabel("Display name").inputValue(), url: await page.url() };

// 3. Two pages: compare a value; keep what the next program needs in state.
const list = await browser.page();
const row = list.locator("tr").filter({ hasText: "Product 42" });
const listed = await row.locator("td.price").textContent();
const detail = await browser.newPage("https://shop.example/product/42"); // control moves to detail
const price = await detail.locator(".price").textContent();
await detail.close(); // releases control
await list.bringToFront(); // takes the list back for the next program
state.product42 = { listed, detail: price };
return listed === price ? "prices match" : state.product42;`;

export const BROWSER_PROGRAM_TOOL_GUIDANCE = `Browser programs (this session): \`run_script\` runs a page program, not a page script: it reads the page, decides, acts and reads back, and returns only its conclusion (a small JSON value). \`browser.page()\` is the page you control, else the page reads use. Writes on pages you opened just work; a write on the user's page needs \`await page.bringToFront()\` first (else \`TAB_NOT_CONTROLLED\`). \`browser.newPage(url)\` and a click that opens a popup move control to the new page, \`page.close()\` releases it. Pages you open close when the turn ends unless you keep them: \`page.keep({ deliverable: true })\` only when the live page itself is the user-facing result or the user asked to keep it open; \`page.keep()\` (one turn) only when your work must continue from this page in a later turn; keep no research, search, source or intermediate page. \`browser.tabs()\` gives each page \`info\` as list_tabs does: do not close a page whose \`info.owner\` is "user", and do not goto away from the page the user is looking at (\`info.visible\`) unless asked. Page JavaScript (\`page.evaluate\`, \`locator.evaluate\`/\`evaluateAll\`, \`$eval\`/\`$$eval\`, \`waitForFunction\`) is for reads the locators cannot express, and runs only on web pages (http or https). Make writes with real input (\`fill\`, \`click\`, \`selectOption\`, \`check\`, \`press\`), never by setting values or submitting forms with page JavaScript. Errors throw (\`try/catch\` what you want to handle). \`WriteOutcomeUnknown\` means a write may have landed: read before anything else; another write on that target is refused (\`UnverifiedWriteRetry\`) until you read. \`JsDialogActive\` (.dialog: { dialogId, type }) means a JavaScript alert, confirm or prompt blocks the page: read it with \`page.observe()\`, decide, then \`page.handleDialog({ dialogId, action: "accept" | "dismiss" })\`. Limits: input.timeout (ms, default ${BROWSER_PROGRAM_DEFAULT_TIMEOUT_MS}, at most ${BROWSER_PROGRAM_MAX_TIMEOUT_MS}), ${BROWSER_PROGRAM_MAX_OPS} page operations, no network or files (page JavaScript cannot reach other sites). Call it from run_code: \`const r = await tools.browser({ action: "run_script", input: { code: String.raw\`...program...\` } }); return r.isError ? (r.data?.failure?.message ?? r.output) : r.data.value;\` — the program's return value is \`r.data.value\`, and run_code's timeout_ms must cover input.timeout. Single-step actions remain for what the library lacks (scroll, drag, upload_files, paste, rich editors).
How to split work into programs, locate, wait and read, the library declarations and example programs are in the \`control-in-app-browser\` Skill, section "Browser Programs".`;

const BROWSER_PROGRAM_CODE_FIELD = Type.String({
  minLength: 1,
  maxLength: 200_000,
  description:
    'run_script only: the program, an async function body with browser, state, sleep and the error classes in scope; `return` a small JSON conclusion.',
});

const BROWSER_PROGRAM_TIMEOUT_FIELD = Type.Number({
  minimum: 0,
  maximum: BROWSER_PROGRAM_MAX_TIMEOUT_MS,
  description: `run_script only: the program's time limit in ms (default ${BROWSER_PROGRAM_DEFAULT_TIMEOUT_MS}). Other actions: milliseconds, wait at most 60000.`,
});

export const BrowserProgramRunScriptInput = Type.Object(
  {
    code: BROWSER_PROGRAM_CODE_FIELD,
    timeout: Type.Optional(
      Type.Number({
        minimum: 1_000,
        maximum: BROWSER_PROGRAM_MAX_TIMEOUT_MS,
        description: `Program time limit in milliseconds (default ${BROWSER_PROGRAM_DEFAULT_TIMEOUT_MS}).`,
      }),
    ),
  },
  { additionalProperties: false },
);

export function buildBrowserProgramProviderInput() {
  const {
    path: _omittedPath,
    code: _oldCode,
    timeout: _oldTimeout,
    ...rest
  } = LocalBrowserToolDef.schema.properties.input.properties;
  return Type.Optional(
    Type.Object(
      {
        ...rest,
        code: Type.Optional(BROWSER_PROGRAM_CODE_FIELD),
        timeout: Type.Optional(BROWSER_PROGRAM_TIMEOUT_FIELD),
      },
      { additionalProperties: false },
    ),
  );
}

export function formatBrowserProgramToolDescription(baseDescription: string): string {
  const pageJsReplacement =
    'Page JavaScript runs only inside programs (page.evaluate and the related library calls), on web pages. Never simulate JavaScript execution through another tool. ';
  return baseDescription
    .replace(
      /Arbitrary JavaScript execution is not available outside `run_script`:[\s\S]*?Never simulate JavaScript execution through another tool\. /u,
      () => pageJsReplacement,
    )
    .replace(
      /When the active provider exposes `run_script`, use it for input[\s\S]*?Prefer single-step actions for ordinary form and link interaction\. /u,
      () => `${BROWSER_PROGRAM_TOOL_GUIDANCE}\n`,
    );
}

export const LocalBrowserInspectEditableTargetsToolDef = {
  name: 'browser_inspect_editable_targets',
  executionMode: 'sequential',
  description: 'List visible editable targets in the active session-scoped Browser tab.',
  schema: Type.Object({
    ...BrowserTargetProps,
    selector: Type.Optional(Type.String({ description: 'Optional root CSS selector.' })),
    limit: Type.Optional(Type.Number({ description: 'Maximum number of targets to return.' })),
  }),
} as const satisfies ToolDefinition;
export type LocalBrowserInspectEditableTargetsToolInput = Static<
  typeof LocalBrowserInspectEditableTargetsToolDef.schema
>;
