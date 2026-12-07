"""Run with ROLEBOOK_TEST_URL pointing at sdks/tests/server.ts."""

import os
import threading
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient
from fastapi_app import create_app


class FastAPIRecipeTest(unittest.TestCase):
    def setUp(self):
        self.url = os.environ["ROLEBOOK_TEST_URL"]
        self.sessions = {"Bearer host-owner": "token-owner", "Bearer host-viewer": "token-viewer"}

    def client(self, scenario="python-recipe", sessions=None):
        mapping = self.sessions if sessions is None else sessions
        return TestClient(
            create_app(
                self.url + "/" + scenario,
                lambda req: mapping.get(req.headers.get("authorization", "")),
            )
        )

    def test_identity_resource_and_failure_boundaries(self):
        with self.client() as client:
            for auth, path, expected in [
                ("Bearer host-owner", "project_1", 200),
                ("Bearer host-viewer", "project_1", 200),
                ("Bearer host-viewer", "project_2", 403),
                ("Bearer host-owner", "missing", 403),
                ("", "project_1", 401),
                ("Bearer forged", "project_1", 401),
            ]:
                with self.subTest(auth=auth, path=path):
                    response = client.get(
                        "/projects/" + path,
                        headers={
                            "Authorization": auth,
                            "X-Actor-Id": "owner",
                            "X-Tenant-Id": "tenant_b",
                        },
                    )
                    self.assertEqual(response.status_code, expected)
                    if expected != 200:
                        self.assertNotIn("protected", response.json())

    def test_upstream_failure_is_not_policy_denial(self):
        for scenario in ("python-recipe-unavailable", "python-recipe-malformed"):
            with self.client(scenario) as client:
                self.assertEqual(
                    client.get(
                        "/projects/project_1", headers={"Authorization": "Bearer host-owner"}
                    ).status_code,
                    503,
                )
        with self.client(sessions={"Bearer host-owner": "invalid-upstream-token"}) as client:
            self.assertEqual(
                client.get(
                    "/projects/project_1", headers={"Authorization": "Bearer host-owner"}
                ).status_code,
                503,
            )

    def test_sdk_runs_off_event_loop(self):
        # The route records its event-loop thread; the synchronous dependency
        # records the thread actually making the SDK call.
        seen = []
        from rolebook import SharingClient

        original = SharingClient.authorize

        def authorize(client, resource, action):
            seen.append(threading.get_ident())
            return original(client, resource, action)

        app = create_app(self.url + "/python-thread", lambda req: "token-owner")

        @app.middleware("http")
        async def capture(request, call_next):
            seen.append(threading.get_ident())
            return await call_next(request)

        with patch.object(SharingClient, "authorize", authorize), TestClient(app) as client:
            self.assertEqual(client.get("/projects/project_1").status_code, 200)
        self.assertEqual(len(seen), 2)
        self.assertNotEqual(seen[0], seen[1])


if __name__ == "__main__":
    unittest.main()
