"""Endpoint details stay out of Member models notices and the Lead transcript."""

import json

from tests.hermes.test_cli import CliCase


class TestModelNotices(CliCase):
    def setUp(self) -> None:
        super().setUp()
        self.ctx.set_setting("member_models", "main")
        url = "https://" + "user:secret@example.invalid/v1?api_key=secret2"
        self.ctx.config["delegation"] = {"model": url}

    def test_health_and_doctor_json(self) -> None:
        for surface, body in (("health", self.api("/health")), ("doctor", self.cli_json("doctor"))):
            with self.subTest(surface=surface):
                self.assertNotIn("secret", json.dumps(body))
                self.assertIn("https://example.invalid", body["member_models_message"])
                self.assertEqual(
                    body["member_models_values"], {"pin": "model", "model": "https://example.invalid"}
                )

    def test_doctor_text(self) -> None:
        result = self.cli("doctor")
        self.assertEqual(result.rc, 0, result.err)
        self.assertNotIn("secret", result.out + result.err)
        self.assertIn("pins every subagent to https://example.invalid.", result.out)

    def test_start_warnings(self) -> None:
        member = {"name": "reader", "role": "scout", "brief": "Read the plan."}
        result = self.ctx.call_as_lead(
            "swarm_admin", {"action": "start", "title": "Check", "members": [member]}, session_id="lead"
        )
        self.assertTrue(result["ok"], result)
        warnings = "\n".join(result["warnings"])
        self.assertNotIn("secret", warnings)
        self.assertIn("pins every subagent to https://example.invalid.", warnings)
