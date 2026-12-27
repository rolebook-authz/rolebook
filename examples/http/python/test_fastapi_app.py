"""Run with ROLEBOOK_TEST_URL pointing at sdks/tests/server.ts."""

import os
import threading
import unittest
from unittest.mock import patch
from urllib.parse import quote

from fastapi.testclient import TestClient
from fastapi_app import create_app, is_resource_id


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


class ProjectIdTest(unittest.TestCase):
    """The ID boundary. A recording client replaces the SDK, so no Sharing server is needed."""

    AT_LIMIT = {"ascii": "a" * 128, "supplementary": "\U0001f600" * 64}
    # 65 supplementary characters are 130 UTF-16 code units.
    ABOVE_LIMIT = {"ascii": "a" * 129, "supplementary": "\U0001f600" * 65}

    def get(self, project_id, authorization="Bearer host-owner"):
        """Return the response and every SDK call, construction included."""
        calls = []

        class RecordingClient:
            def __init__(self, *args, **kwargs):
                calls.append("construct")

            def authorize(self, resource, action):
                calls.append((resource, action))
                return {"allowed": True, "code": "ALLOWED"}

        app = create_app(
            "http://sharing.invalid",
            lambda req: (
                "token-owner" if req.headers.get("authorization") == "Bearer host-owner" else None
            ),
        )
        with patch("fastapi_app.SharingClient", RecordingClient), TestClient(app) as client:
            response = client.get(
                "/projects/" + quote(project_id, safe=""), headers={"Authorization": authorization}
            )
        return response, calls

    def test_longest_id_reaches_authorize_unchanged(self):
        for name, project_id in self.AT_LIMIT.items():
            with self.subTest(name):
                response, calls = self.get(project_id)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json(), {"id": project_id, "protected": True})
                self.assertEqual(
                    calls, ["construct", ({"type": "project", "id": project_id}, "read")]
                )

    def test_longer_id_is_a_client_error_without_an_sdk_call(self):
        for name, project_id in self.ABOVE_LIMIT.items():
            with self.subTest(name):
                response, calls = self.get(project_id)
                self.assertEqual(response.status_code, 400)
                # The whole body: no protected data and no echo of the ID.
                self.assertEqual(response.json(), {"detail": "Invalid project ID"})
                self.assertEqual(calls, [])

    def test_authentication_comes_before_the_id_check(self):
        for project_id in (*self.AT_LIMIT.values(), *self.ABOVE_LIMIT.values()):
            for authorization in ("", "Bearer forged"):
                with self.subTest(length=len(project_id), authorization=authorization):
                    response, calls = self.get(project_id, authorization)
                    self.assertEqual(response.status_code, 401)
                    self.assertEqual(response.json(), {"detail": "Authentication required"})
                    self.assertEqual(calls, [])

    def test_id_contract(self):
        # An HTTP path cannot carry the refused values below as a project ID, so check them here.
        for value in ("a", " ", "e\u0301", *self.AT_LIMIT.values()):
            with self.subTest(value=ascii(value)):
                self.assertTrue(is_resource_id(value))
        for value in ("", "\ud800", "a\udc00", None, 1, b"a", *self.ABOVE_LIMIT.values()):
            with self.subTest(value=ascii(value)):
                self.assertFalse(is_resource_id(value))

    def test_host_configuration_error_is_not_a_client_error(self):
        app = create_app("not-a-url", lambda req: "token-owner")
        with TestClient(app) as client, self.assertRaisesRegex(ValueError, "base_url"):
            client.get("/projects/project_1")


if __name__ == "__main__":
    unittest.main()
