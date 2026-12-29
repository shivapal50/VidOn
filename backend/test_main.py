import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend.main import (
    apply_format,
    download_error_message,
    is_youtube_access_blocked,
    remove_cookie_copy,
)


class ApplyFormatTests(unittest.TestCase):
    def test_read_only_cookie_file_uses_writable_temporary_copy(self):
        contents = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t2000000000\tTEST\tDUMMY\n"
        with tempfile.TemporaryDirectory() as temp_dir:
            source = Path(temp_dir) / "YouTube-cookies.txt"
            source.write_text(contents, encoding="utf-8")
            source.chmod(stat.S_IREAD)
            try:
                with patch.dict(
                    os.environ,
                    {
                        "YTDLP_COOKIES_FILE": str(source),
                        "YTDLP_COOKIES_FROM_BROWSER": "",
                    },
                ):
                    options = {}
                    cookie_copy = apply_format(options, "best")

                if cookie_copy is None:
                    self.fail("Expected a writable cookie copy.")
                try:
                    self.assertNotEqual(cookie_copy, source)
                    self.assertEqual(options["cookiefile"], str(cookie_copy))
                    self.assertEqual(cookie_copy.read_text(encoding="utf-8"), contents)
                    self.assertTrue(os.access(cookie_copy, os.W_OK))
                finally:
                    remove_cookie_copy(cookie_copy)

                self.assertFalse(cookie_copy.exists())
            finally:
                source.chmod(stat.S_IREAD | stat.S_IWRITE)


class DownloadErrorMessageTests(unittest.TestCase):
    def test_youtube_bot_check_is_clear_and_non_retryable(self):
        error = RuntimeError(
            "ERROR: [youtube] Sign in to confirm you’re not a bot."
        )

        self.assertTrue(is_youtube_access_blocked(error))
        message = download_error_message(error, youtube=True)
        self.assertIn("hosted backend", message)
        self.assertIn("retrying this job will not fix it", message)
        self.assertNotIn("ERROR:", message)

    def test_youtube_http_403_is_classified_as_a_provider_block(self):
        error = RuntimeError("HTTP Error 403: Forbidden")

        self.assertTrue(is_youtube_access_blocked(error))
        self.assertIn("hosted backend", download_error_message(error, youtube=True))

    def test_unrelated_errors_are_not_classified_as_youtube_blocks(self):
        error = RuntimeError("The provider returned an unexpected response.")

        self.assertFalse(is_youtube_access_blocked(error))


if __name__ == "__main__":
    unittest.main()
