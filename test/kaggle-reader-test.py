"""Offline contract tests using real official SDK request/response types."""
import datetime as dt
import importlib.util
import io
import json
import sys
from pathlib import Path
from types import SimpleNamespace as NS
import unittest

sys.dont_write_bytecode = True

spec = importlib.util.spec_from_file_location("reader", Path(__file__).resolve().parents[1] / "src/core/kaggle-reader.py")
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)

from kagglesdk.security.types.oauth_service import IntrospectTokenResponse
from kagglesdk.kernels.types.kernels_api_service import (
    ApiGetAcceleratorQuotaStatisticsResponse, ApiListKernelsResponse,
    ApiGetKernelSessionStatusResponse, ApiKernelMetadata,
)
from kagglesdk.kernels.types.kernels_enums import KernelWorkerStatus, KernelsListViewType, KernelsListSortType

TOKEN = "KGAT_fixture-only-contract-token"


class Client:
    def __init__(self, active=True, quota_error=None, list_error=None, status_error=None, count=1):
        self.active, self.quota_error, self.list_error, self.status_error = active, quota_error, list_error, status_error
        self.count, self.pages, self.quota_calls = count, [], 0
        self.security = NS(oauth_client=NS(introspect_token=self.identity))
        self.kernels = NS(kernels_api_client=NS(get_accelerator_quota_statistics=self.quota, list_kernels=self.listing, get_kernel_session_status=self.status))
        self.refs = []

    def __enter__(self): return self
    def __exit__(self, *_): return False

    def identity(self, request):
        assert request.token == TOKEN
        response = IntrospectTokenResponse()
        response.active, response.username = self.active, "fixtureuser"
        return response

    def quota(self, request):
        self.quota_calls += 1
        if self.quota_error: raise self.quota_error
        # Nested quota data exercises the official response properties and timedelta units.
        response = ApiGetAcceleratorQuotaStatisticsResponse()
        from kagglesdk.kernels.types.kernels_api_service import ApiAcceleratorQuota
        item = ApiAcceleratorQuota()
        item.time_used, item.total_time_allowed, item.time_reserved = dt.timedelta(hours=10), dt.timedelta(hours=30), dt.timedelta(hours=2)
        response.gpu_quota = item
        response.quota_refresh_time = dt.datetime(2026, 10, 15, tzinfo=dt.timezone.utc)
        return response

    def listing(self, request):
        self.pages.append(request.page)
        if self.list_error: raise self.list_error
        assert request.group == KernelsListViewType.PROFILE
        assert request.sort_by == KernelsListSortType.DATE_RUN
        assert request.page_size == 12
        notebook = ApiKernelMetadata()
        notebook.ref, notebook.title, notebook.enable_gpu = "fixtureuser/job", "Job", True
        response = ApiListKernelsResponse()
        response.kernels = [notebook]
        if self.count != 1:
            response.kernels = []
            for i in range(self.count):
                item = ApiKernelMetadata()
                item.ref, item.title = f"fixtureuser/page-{request.page}-job-{i}", f"Job {i}"
                response.kernels.append(item)
        return response

    def status(self, request):
        self.refs.append(request.user_name + "/" + request.kernel_slug)
        if self.status_error: raise self.status_error
        response = ApiGetKernelSessionStatusResponse()
        response.status = KernelWorkerStatus.RUNNING
        return response


def http_error(code):
    error = RuntimeError("Fixture contains sensitive request " + TOKEN)
    error.response = NS(status_code=code)
    return error


class Contract(unittest.TestCase):
    def read(self, client, **fields):
        return reader.read_account({"action": "refresh", "token": TOKEN, **fields}, lambda: client)

    def test_supported_package_version_bounds(self):
        for version in ("2.2.4", "2.2.4.post1", "2.3.0"):
            self.assertTrue(reader.version_ok(version, (2, 2, 4), (3, 0, 0)))
        for version in (None, "2.2.3", "3.0.0", "2.2.4rc1"):
            self.assertFalse(reader.version_ok(version, (2, 2, 4), (3, 0, 0)))
        self.assertTrue(reader.version_ok("0.1.37", (0, 1, 37), (1, 0, 0)))
        self.assertFalse(reader.version_ok("1.0.0", (0, 1, 37), (1, 0, 0)))

    def test_versions_and_quota_units(self):
        self.assertTrue(reader.versions()["supported"])
        client = Client()
        result = self.read(client, watch=["fixtureuser/job", "fixtureuser/pinned", "invalid"])
        self.assertTrue(result["ok"])
        self.assertEqual(result["quota"][0]["remaining"], 20)
        self.assertEqual(result["quota"][0]["reserved"], 2)
        self.assertEqual(client.refs, ["fixtureuser/job", "fixtureuser/pinned"])
        self.assertEqual(result["notebooks"][0]["status"], "running")
        self.assertEqual(result["notebooks"][0]["accelerator"], "GPU")
        self.assertNotIn(TOKEN, json.dumps(result))

    def test_identity_mismatch_and_revocation(self):
        self.assertEqual(self.read(Client(), username="other")["code"], "KAGGLE_IDENTITY")
        self.assertEqual(self.read(Client(False))["code"], "KAGGLE_AUTH")
        result = reader.read_account({"action": "verify", "token": TOKEN}, lambda: Client())
        self.assertEqual(result, {"ok": True, "username": "fixtureuser"})

    def test_partial_errors_and_pinned_fallback(self):
        result = self.read(Client(quota_error=http_error(429), list_error=http_error(403), status_error=http_error(404)), watch=["fixtureuser/pinned"])
        self.assertEqual(result["quotaError"], "KAGGLE_RATE_LIMIT")
        self.assertEqual(result["notebooksError"], "KAGGLE_FORBIDDEN")
        self.assertEqual(result["notebooks"][0]["errorCode"], "KAGGLE_NOT_FOUND")
        self.assertEqual(result["notebooks"][0]["status"], "unknown")
        self.assertNotIn(TOKEN, json.dumps(result))

    def test_pagination_uses_requested_page_without_quota_or_pinned_calls(self):
        client = Client(count=12)
        result = self.read(client, action="notebooks", page=2, watch=["fixtureuser/pinned"])
        self.assertEqual(client.pages, [2])
        self.assertEqual(client.quota_calls, 0)
        self.assertNotIn("quota", result)
        self.assertEqual(result["page"], 2)
        self.assertTrue(result["hasMore"])
        self.assertEqual(len(result["notebooks"]), 12)
        self.assertEqual(len(client.refs), 12)
        self.assertNotIn("fixtureuser/pinned", client.refs)
        self.assertNotIn(TOKEN, json.dumps(result))
        for count in (0, 5):
            result = self.read(Client(count=count), action="notebooks", page=3)
            self.assertFalse(result["hasMore"])
            self.assertEqual(len(result["notebooks"]), count)

    def test_pagination_errors_are_safe_and_invalid_pages_do_not_list(self):
        for page in (True, "2", 0, -1, 1000001):
            client = Client()
            self.assertEqual(self.read(client, action="notebooks", page=page)["code"], "KAGGLE_REQUEST")
            self.assertEqual(client.pages, [])
            self.assertEqual(client.quota_calls, 0)
        result = self.read(Client(list_error=http_error(429)), action="notebooks", page=2)
        self.assertEqual(result["notebooksError"], "KAGGLE_RATE_LIMIT")
        self.assertNotIn("hasMore", result)
        self.assertNotIn(TOKEN, json.dumps(result))

    def run_main(self, data):
        stdin, stdout = sys.stdin, sys.stdout
        sys.stdin, sys.stdout = io.TextIOWrapper(io.BytesIO(data), encoding="cp1252"), io.StringIO()
        try:
            reader.main()
            return json.loads(sys.stdout.getvalue())
        finally:
            sys.stdin, sys.stdout = stdin, stdout

    def test_probe_accepts_utf8_bom_from_windows_powershell(self):
        # Windows PowerShell 5.1 prefixes child stdin with a BOM when the console input encoding is UTF-8.
        for data in (b'{"action":"probe"}', b'\xef\xbb\xbf{"action":"probe"}'):
            result = self.run_main(data)
            self.assertTrue(result["ok"])
            self.assertIn("supported", result)

    def test_malformed_request_is_not_reported_as_network_error(self):
        for data in (b"", b"not json", b"[]", b"\xff\xfe{}"):
            self.assertEqual(self.run_main(data), {"ok": False, "code": "KAGGLE_REQUEST"})


if __name__ == "__main__":
    unittest.main()
