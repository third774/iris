import json
import subprocess
import sys
import unittest


class Adapter(unittest.TestCase):
    def test_catalog(self):
        with subprocess.Popen(
            [sys.executable, "adapter.py"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        ) as p:
            try:

                def rpc(method, params):
                    p.stdin.write(
                        json.dumps(
                            dict(jsonrpc="2.0", id=1, method=method, params=params)
                        )
                        + "\n"
                    )
                    p.stdin.flush()
                    return json.loads(p.stdout.readline())

                self.assertIn(
                    "tools",
                    rpc("initialize", {"protocolVersion": "2025-11-25"})["result"][
                        "capabilities"
                    ],
                )
                self.assertIn(
                    "inbox",
                    [x["name"] for x in rpc("tools/list", {})["result"]["tools"]],
                )
                self.assertEqual(
                    rpc("events/list", {})["result"]["events"][0]["name"],
                    "iris.pending",
                )
                self.assertIn(
                    "error",
                    rpc(
                        "events/subscribe",
                        dict(
                            name="iris.pending",
                            delivery=dict(
                                mode="webhook", url="https://example.org/webhooks/test"
                            ),
                        ),
                    ),
                )
            finally:
                p.terminate()
