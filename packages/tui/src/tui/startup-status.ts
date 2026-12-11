const STARTUP_STATUS_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
const STARTUP_STATUS_INTERVAL_MS = 80;

export interface TuiStartupStatus {
  refresh(): void;
  stop(): void;
}

export function startTuiStartupStatus(
  render: (status: string | undefined) => void,
  label: () => string = () => 'Starting server...',
): TuiStartupStatus {
  let frameIndex = 0;
  let stopped = false;

  const notify = (status: string | undefined) => {
    try {
      render(status);
    } catch {
      // Startup feedback must never affect Runtime or TUI initialization.
    }
  };
  const currentFrame = () =>
    STARTUP_STATUS_FRAMES[
      (frameIndex + STARTUP_STATUS_FRAMES.length - 1) % STARTUP_STATUS_FRAMES.length
    ];
  const renderFrame = () => {
    if (stopped) return;
    notify(`${STARTUP_STATUS_FRAMES[frameIndex]} ${label()}`);
    frameIndex = (frameIndex + 1) % STARTUP_STATUS_FRAMES.length;
  };

  renderFrame();
  const interval = setInterval(renderFrame, STARTUP_STATUS_INTERVAL_MS);
  interval.unref?.();

  return {
    refresh() {
      if (stopped) return;
      notify(`${currentFrame()} ${label()}`);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(interval);
      notify(undefined);
    },
  };
}
