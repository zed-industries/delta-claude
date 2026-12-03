#!/usr/bin/env python3
"""Check that `isProcessTimeout` still recognizes the installed Claude Code's `process.run` timeout.

Claude Code rejects a command it kills at its `timeoutMs` with no error code, only a message, which
`hooks/cli/thread-commands.ts` reads. This loads a throwaway plugin into the installed `claude`, has it
time out a real `sleep` and fail to start a missing program, and matches both rejections against the
plugin's own pattern. No credentials are needed: session start hooks run before the sign-in exit.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

PROBE = r"""
async function rejection($, argv) {
  try { await $.process.run(argv, { timeoutMs: 300 }) } catch (error) { return String(error?.message ?? error) }
  return 'resolved'
}
export function register(on) {
  on('session.start', async ($, e, next) => {
    const out = await $.env.get('PROBE_OUT')
    await $.fs.write(out, JSON.stringify({
      timeout: await rejection($, ['sleep', '5']),
      missing: await rejection($, ['/nonexistent/delta-timeout-probe']),
    }))
    return next(e)
  })
}
"""


def plugin_pattern():
    source = (Path(__file__).resolve().parents[1] / "hooks/cli/thread-commands.ts").read_text()
    body = re.search(r"export function isProcessTimeout\(message: string\): boolean \{\n\s*return /(.+)/\.test\(message\)", source)
    if body is None:
        raise AssertionError("isProcessTimeout's pattern was not found in hooks/cli/thread-commands.ts")
    return re.compile(body[1])


class ProcessTimeout(unittest.TestCase):
    def test_installed_claude_code_timeout_matches_the_plugin_pattern(self):
        with tempfile.TemporaryDirectory(prefix="delta timeout probe ") as root:
            root = Path(root)
            plugin = root / "plugin"
            (plugin / ".claude-plugin").mkdir(parents=True)
            (plugin / "hooks").mkdir()
            (plugin / ".claude-plugin/plugin.json").write_text(
                '{"name": "timeout-probe", "version": "0.0.1", "description": "Timeout probe"}')
            (plugin / "hooks/hooks.json").write_text('{"description": "Timeout probe", "modules": ["./probe.js"]}')
            (plugin / "hooks/probe.js").write_text(PROBE)
            out = root / "out.json"
            env = {key: value for key, value in os.environ.items()
                   if key not in ("CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY")}
            env.update(CLAUDE_CONFIG_DIR=str(root / "config"), PROBE_OUT=str(out))
            subprocess.run(["claude", "-p", "--plugin-dir", str(plugin), "Probe."], env=env, cwd=root,
                           stdin=subprocess.DEVNULL, capture_output=True, timeout=120)
            self.assertTrue(out.exists(), "the probe plugin's session start hook did not run")
            seen = json.loads(out.read_text())
        pattern = plugin_pattern()
        self.assertRegex(seen["timeout"], pattern)
        self.assertNotRegex(seen["missing"], pattern)


if __name__ == "__main__":
    unittest.main()
