import { ProcessTerminal } from "../../../src/tui/engine/terminal.js";
import { TuiMainScreen } from "../../../src/tui/engine/tui-main-screen.js";

// Exit-path probe for W5: the TuiBase process exit handler (target Pi 5262a58d)
// must invoke terminal.restoreOnExit() when a process exits without stop().
const tui = new TuiMainScreen(new ProcessTerminal());
tui.start();
if (process.argv[2] === "stop") tui.stop({ preserveScreen: true });
process.exit(0);
