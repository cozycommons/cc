import os
import tempfile
import unittest

from staging_guard import require_staging

HOST = "box.tail1234.ts.net"
GOOD = {
    "ARCADE_STAGING": "1", "ARCADE_STAGING_TAILNET_HOST": HOST, "SUPABASE_URL": "http://127.0.0.1:56321",
    "SUPABASE_DB_URL": "postgresql://postgres:postgres@127.0.0.1:56322/postgres",
    "ARCADE_STAGING_PAGE_ORIGIN": f"https://{HOST}:8453", "ARCADE_PLAYER_ORIGIN": f"https://{HOST}:8454",
    "ARCADE_STAGING_API_ORIGIN": f"https://{HOST}:8455", "ARCADE_STAGING_SUPABASE_ORIGIN": f"https://{HOST}:8456",
}


class StagingGuardTest(unittest.TestCase):
    def setUp(self):
        self.previous = os.getcwd()
        self.directory = tempfile.TemporaryDirectory()
        os.chdir(self.directory.name)

    def tearDown(self):
        os.chdir(self.previous)
        self.directory.cleanup()

    def test_accepts_the_tailnet_environment(self):
        self.assertEqual(require_staging(GOOD).player, f"https://{HOST}:8454")

    def test_refuses_without_the_flag(self):
        with self.assertRaises(SystemExit):
            require_staging({**GOOD, "ARCADE_STAGING": ""})

    def test_refuses_a_non_tailnet_origin(self):
        for name, value in [("ARCADE_STAGING_TAILNET_HOST", "cozycommons.dev"),
                            ("ARCADE_STAGING_PAGE_ORIGIN", "https://cozycommons.dev"),
                            ("ARCADE_PLAYER_ORIGIN", "https://other.tail1234.ts.net:8454"),
                            ("ARCADE_STAGING_API_ORIGIN", f"http://{HOST}:8455")]:
            with self.subTest(name=name), self.assertRaises(SystemExit):
                require_staging({**GOOD, name: value})

    def test_refuses_any_other_database(self):
        for name, value in [("SUPABASE_URL", "https://abc.supabase.co"),
                            ("SUPABASE_DB_URL", "postgresql://postgres@127.0.0.1:54322/postgres"),
                            ("SUPABASE_DB_URL", "postgresql://postgres@db.abc.supabase.co:5432/postgres")]:
            with self.subTest(value=value), self.assertRaises(SystemExit):
                require_staging({**GOOD, name: value})

    def test_refuses_production_names_anywhere(self):
        with self.assertRaises(SystemExit):
            require_staging({**GOOD, "CORS_EXTRA_ORIGINS": "https://cozycommons.dev"})

    def test_refuses_a_dotenv_file(self):
        open(".env.local", "w").close()
        with self.assertRaises(SystemExit):
            require_staging(GOOD)


if __name__ == "__main__":
    unittest.main()
