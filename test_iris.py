import io
import runpy
import sqlite3
import unittest
from unittest.mock import patch

import iris


class Test(unittest.TestCase):
    def test_cli_message_limit(self):
        exact = "é" * 1024
        for op in ("send", "reply"):
            for text in (exact, exact + "\n", "a" * 2048 + "\nsecond line"):
                stdin = io.TextIOWrapper(io.BytesIO(text.encode()), encoding="utf-8")
                with (
                    self.subTest(op=op, size=len(text.encode())),
                    patch("sys.argv", ["iris.py", op, "trial"]),
                    patch("sys.stdin", stdin),
                    patch("sys.stdout", io.StringIO()),
                    patch("sys.stderr", io.StringIO()) as err,
                    patch("socket.socket") as sock,
                    patch("pwd.getpwuid") as user,
                ):
                    conn = sock.return_value.__enter__.return_value
                    conn.getsockopt.return_value = bytes(12)
                    conn.makefile.return_value = io.BytesIO(b"{}\n")
                    user.return_value.pw_name = iris.USERS[0]
                    with self.assertRaises(SystemExit) as exit_code:
                        runpy.run_path(iris.__file__, run_name="__main__")
                    if text == exact:
                        self.assertEqual(exit_code.exception.code, 0)
                        conn.sendall.assert_called_once_with(
                            iris.pack(dict(op=op, id="trial", text=exact))
                        )
                    else:
                        self.assertNotEqual(exit_code.exception.code, 0)
                        self.assertIn("2048", err.getvalue())
                        sock.assert_not_called()

    def test_mail(self):
        db = sqlite3.connect(":memory:")
        db.row_factory = sqlite3.Row
        db.execute(
            "create table mail(sender,id,created,body,answer,primary key(sender,id))"
        )
        iris.init(db)
        a, b = iris.USERS

        def call(u, op, t=""):
            return iris.handle(db, u, dict(op=op, id="trial", text=t))

        with self.assertRaises(PermissionError):
            call("untrusted", "inbox")
        with self.assertRaises(ValueError):
            call(a, "exec", "test")
        for x, y in ((a, b), (b, a)):
            self.assertEqual(call(x, "send", "hey")["state"], "queued")
            self.assertEqual(call(x, "send", "hey")["state"], "duplicate")
            self.assertIn("error", call(x, "send", "changed"))
            self.assertEqual(call(y, "inbox")[0]["body"], "hey")
            self.assertIn("error", call(x, "reply", "wrong"))
            self.assertEqual(call(y, "reply", "ok")["state"], "answered")
            self.assertEqual(call(x, "status")["answer"], "ok")
            self.assertFalse(call(y, "inbox"))


if __name__ == "__main__":
    unittest.main()
