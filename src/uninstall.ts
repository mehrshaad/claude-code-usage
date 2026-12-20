// Run by VS Code with plain Node once the extension is uninstalled
// (package.json "vscode:uninstall"). Gives Claude Code back the status line
// it had before the meter was added.
import { defaultClaudeDir, remove } from './claudeStatusLine';

try { remove(defaultClaudeDir()); } catch { /* nothing to restore, or settings.json unreadable: leave it */ }
