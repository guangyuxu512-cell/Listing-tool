"""Attach DrissionPage 3.2.35 to an existing local browser only."""

import json
from importlib.metadata import version
from pathlib import Path
from queue import Empty
from socket import create_connection as create_local_connection
from uuid import uuid4
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from DrissionPage import ChromiumOptions, ChromiumPage
from DrissionPage.chromium_driver import ChromiumDriver
from DrissionPage.chromium_page import Alert
from DrissionPage.chromium_tab import ChromiumTab
from websocket import WebSocketConnectionClosedException, WebSocketException, WebSocketTimeoutException
from websocket import create_connection as create_websocket_connection
from rpa.core.upload_cleanup import cleanup_stale_uploads, create_upload_directory


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _read_json(port, path):
    opener = build_opener(ProxyHandler({}), _NoRedirect())
    with opener.open(Request(f'http://127.0.0.1:{port}{path}'), timeout=2) as response:
        raw = response.read(1048577)
    if len(raw) > 1048576:
        raise ValueError('invalid debugging endpoint')
    return json.loads(raw)


class _SafeDriver(ChromiumDriver):
    """Stop the old driver's pending calls when a websocket closes or fails."""
    def start(self):
        if self._started:
            return False
        endpoint = urlparse(self._websocket_url or '')
        if endpoint.scheme != 'ws' or endpoint.hostname not in ('127.0.0.1', 'localhost') or not endpoint.port:
            raise ValueError('invalid local browser websocket')
        # A browser debugging socket is always local. Supplying a connected
        # socket prevents websocket-client from using HTTP_PROXY for loopback.
        raw_socket = create_local_connection((endpoint.hostname, endpoint.port), timeout=5)
        try:
            self._ws = create_websocket_connection(self._websocket_url, socket=raw_socket,
                                                    enable_multithread=True, suppress_origin=True)
        except BaseException:
            raw_socket.close()
            raise
        self._started = True
        self.status = self._STARTED_
        self._stopped.clear()
        self._recv_th.start()
        self._handle_event_th.start()
        return True

    def _recv_loop(self):
        while not self._stopped.is_set():
            try:
                self._ws.settimeout(1)
                raw = self._ws.recv()
                if not raw:
                    self.stop()
                    return
                message = json.loads(raw)
                if not isinstance(message, dict):
                    raise ValueError('invalid websocket message')
            except WebSocketTimeoutException:
                continue
            except (WebSocketException, WebSocketConnectionClosedException, OSError, ValueError, AttributeError):
                self.stop()
                return
            if 'method' in message:
                self.event_queue.put(message)
            elif 'id' in message and message['id'] in self.method_results:
                self.method_results[message['id']].put(message)

    def _handle_event_loop(self):
        while not self._stopped.is_set():
            try:
                event = self.event_queue.get(timeout=1)
            except Empty:
                continue
            callback = self.event_handlers.get(event.get('method'))
            if callback:
                try:
                    callback(**event.get('params', {}))
                except Exception:
                    # The page state is uncertain; fail pending operations closed.
                    self.stop()
                    return


class _SafeAttached:
    def _driver_init(self, tab_id):
        self._is_loading = True
        self._tab_obj = _SafeDriver(tab_id=tab_id, tab_type='page', address=self.address)
        self._tab_obj.start()
        self._tab_obj.DOM.enable()
        self._tab_obj.Page.enable()
        self._tab_obj.call_method('Emulation.setFocusEmulationEnabled', enabled=True)
        self._tab_obj.Page.frameStoppedLoading = self._onFrameStoppedLoading
        self._tab_obj.Page.frameStartedLoading = self._onFrameStartedLoading
        self._tab_obj.DOM.documentUpdated = self._onDocumentUpdated
        self._tab_obj.Page.loadEventFired = self._onLoadEventFired
        self._tab_obj.Page.frameNavigated = self._onFrameNavigated


class _ExistingTab(_SafeAttached, ChromiumTab):
    def _chromium_init(self):
        super()._chromium_init()
        self._control_session.trust_env = False


class _ExistingBrowser(_SafeAttached, ChromiumPage):
    """Skip DP 3.2's automatic browser launch and global download changes.

    This is specific to the pinned release's internal lifecycle. A disappearing
    endpoint fails the attachment instead of launching a new browser.
    """
    def __init__(self, options, tab_id, browser_id):
        self._existing_browser_id = browser_id
        self._attached_tabs = {}
        self._upload_dirs = {}
        try:
            cleanup_stale_uploads()
        except (OSError, ValueError):
            pass
        super().__init__(options, tab_id=tab_id)

    def _connect_browser(self, tab_id=None):
        self._chromium_init()
        self._control_session.trust_env = False
        self._driver_init(tab_id)
        self._page_init()
        self._get_document()
        self._first_run = False

    def _page_init(self):
        self._browser_driver = _SafeDriver(self._existing_browser_id, 'browser', self.address)
        self._browser_driver.start()
        self._alert = Alert()
        self._tab_obj.Page.javascriptDialogOpening = self._on_alert_open
        self._tab_obj.Page.javascriptDialogClosed = self._on_alert_close
        self._rect = None
        self._main_tab = self.tab_id
        self._process_id = None

    def get_tab(self, tab_id=None):
        tab_id = tab_id or self.tab_id
        tab = self._attached_tabs.get(tab_id)
        if tab is None or not tab.is_alive:
            tab = _ExistingTab(self, tab_id)
            self._attached_tabs[tab_id] = tab
        return tab

    def upload_path(self, tab_id, payload):
        """Keep the downloaded image on disk until its tab or worker closes."""
        if not isinstance(payload, dict):
            raise ValueError('无效的上传文件')
        name, content = payload.get('name'), payload.get('buffer')
        if (not isinstance(name, str) or not name or len(name) > 100 or
                name in ('.', '..') or Path(name).name != name or
                not isinstance(content, bytes) or not content):
            raise ValueError('无效的上传文件')
        folder = self._upload_dirs.get(tab_id)
        if folder is None:
            folder = create_upload_directory()
            self._upload_dirs[tab_id] = folder
        target_dir = Path(folder.name, uuid4().hex)
        target_dir.mkdir()
        target = target_dir / name
        target.write_bytes(content)
        return str(target)

    def release_uploads(self, tab_id):
        folder = self._upload_dirs.pop(tab_id, None)
        if folder:
            folder.cleanup()

    def disconnect(self):
        try:
            for tab in self._attached_tabs.values():
                tab.driver.stop()
            self.driver.stop()
            self.browser_driver.stop()
        finally:
            for tab_id in list(self._upload_dirs):
                self.release_uploads(tab_id)


def attach_existing_browser(port: int):
    if version('DrissionPage') != '3.2.35':
        raise RuntimeError('unsupported DrissionPage version')
    if type(port) is not int or not 1024 <= port <= 65535:
        raise ValueError('invalid debugging port')
    try:
        endpoint = urlparse(_read_json(port, '/json/version')['webSocketDebuggerUrl'])
        if (endpoint.scheme != 'ws' or endpoint.hostname not in ('127.0.0.1', 'localhost') or
                endpoint.port != port or not endpoint.path.startswith('/devtools/browser/') or
                not endpoint.path.split('/')[-1]):
            raise ValueError('invalid debugging endpoint')
        tabs = _read_json(port, '/json/list')
        tab = next(item for item in tabs if item.get('type') == 'page' and item.get('id'))
    except (OSError, ValueError, KeyError, TypeError, StopIteration) as error:
        raise ValueError('browser debugging endpoint unavailable') from error
    options = ChromiumOptions(read_file=False).set_paths(local_port=port)
    return _ExistingBrowser(options, tab['id'], endpoint.path.split('/')[-1])
