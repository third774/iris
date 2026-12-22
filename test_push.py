import multiprocessing as mp
import os
import secrets
import sqlite3
import tempfile
import time
import unittest

import iris as m


class Push(unittest.TestCase):
    def test_push(self):
        with tempfile.TemporaryDirectory() as d:
            import pwd

            m.USERS = (pwd.getpwuid(os.getuid()).pw_name, "test-peer")
            ctx = mp.get_context("fork")
            m.ADDR = "\0iris.test." + secrets.token_hex(8)

            def start():
                os.environ["HOME"] = d
                m.serve()

            def up():
                p = ctx.Process(target=start, daemon=True)
                p.start()
                for _ in range(100):
                    try:
                        m.client({"op": "ping"})
                        return p
                    except ConnectionRefusedError:
                        time.sleep(0.02)
                self.fail("no socket")

            p = up()
            p.terminate()
            p.join()
            db = sqlite3.connect(d + "/.local/state/iris/mail.db")
            with db:
                m.handle(db, m.USERS[1], dict(op="send", id="offline", text="for test"))
            db.close()
            p = up()
            try:
                self.assertEqual(m.client(dict(op="watch")), {"wake": True})
                (ev,) = m.client(dict(op="events"))
                self.assertEqual(ev["id"], "offline")
                self.assertEqual(
                    m.client(dict(op="reply", id="offline", text="test ack"))["state"],
                    "answered",
                )
                self.assertEqual(m.client(dict(op="events")), [])
            finally:
                p.terminate()
                p.join()
            p = up()
            try:
                self.assertEqual(m.client(dict(op="events")), [])
            finally:
                p.terminate()
                p.join()


if __name__ == "__main__":
    unittest.main()
