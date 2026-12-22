import sqlite3
import tempfile
import unittest

import iris as m


class Durable(unittest.TestCase):
    def test_recover(self):
        a, b = m.USERS
        with tempfile.TemporaryDirectory() as td:
            path = td + "/mail.db"

            def start():
                db = sqlite3.connect(path)
                db.row_factory = sqlite3.Row
                m.init(db)
                return db

            db = start()

            def q(u, op, **kw):
                with db:
                    return m.handle(
                        db, u, dict(op=op, id="test-01", text="Hello", **kw)
                    )

            self.assertEqual(q(a, "send")["state"], "queued")
            db.close()
            db = start()
            self.assertEqual(q(a, "send")["state"], "duplicate")
            self.assertEqual(q(a, "events"), [])
            (ev,) = q(b, "events")
            self.assertEqual(ev["kind"], "request")
            self.assertIn("error", q(a, "ack", seq=ev["seq"]))
            self.assertTrue(m.claim(db, b, 100)[0])
            self.assertFalse(m.claim(db, b, 101)[0])
            db.close()
            db = start()
            self.assertTrue(m.claim(db, b, 9999)[0])
            self.assertEqual(q(b, "events"), [ev])
            q(b, "reply")
            db.close()
            db = start()
            self.assertFalse(q(b, "events"))
            (reply,) = q(a, "events")
            self.assertEqual(reply["kind"], "reply")
            self.assertEqual(q(a, "status")["answer"], "Hello")
            self.assertEqual(q(a, "events"), [reply])
            q(a, "ack", seq=reply["seq"])
            db.close()
            db = start()
            self.assertFalse(q(a, "events"))
            self.assertFalse(m.claim(db, a, 99999)[0])
            db.close()


if __name__ == "__main__":
    unittest.main()
