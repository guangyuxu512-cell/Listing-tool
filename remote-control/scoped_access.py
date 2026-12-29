"""Recoverable AI credentials with explicit permissions and window scope."""
from __future__ import annotations

import hmac
import json
import uuid

from cryptography.fernet import InvalidToken
from relay_contract import ApiError, HEX_ID, clean_string, digest, encoded, token


PERMISSIONS = {
    'window.read': '查看授权窗口和店铺',
    'task.read': '查看上架任务和结果',
    'task.create': '提交上架任务',
    'task.stop': '停止或取消上架任务',
    'package.read': '查看上架资料包',
    'package.write': '准备上架资料包和图片',
}


def create_tables(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS listing_access_tokens (
            id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, token_cipher TEXT NOT NULL,
            name TEXT NOT NULL, permissions TEXT NOT NULL, windows_json TEXT,
            expires_at INTEGER, enabled INTEGER NOT NULL DEFAULT 1, revoked_at INTEGER,
            created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS listing_access_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT, token_id TEXT NOT NULL,
            action TEXT NOT NULL, occurred_at INTEGER NOT NULL
        );
    ''')


class ScopedAccess:
    def __init__(self, store):
        self.store = store

    @staticmethod
    def _permissions(value):
        if not isinstance(value, list) or not value or any(not isinstance(x, str) for x in value):
            raise ApiError(400, '请选择权限')
        result = sorted(set(value))
        if not set(result) <= PERMISSIONS.keys():
            raise ApiError(400, '包含未知权限')
        return result

    @staticmethod
    def _windows(db, value):
        if value is None:
            return None
        if not isinstance(value, list) or not value or len(value) > 1000:
            raise ApiError(400, '请选择窗口')
        if any(not isinstance(item, str) or not HEX_ID.fullmatch(item) for item in value):
            raise ApiError(400, '窗口标识无效')
        ids = sorted(set(value))
        for window_id in ids:
            if not db.execute('SELECT 1 FROM workers WHERE id=? AND enabled=1 AND worker_hash IS NOT NULL', (window_id,)).fetchone():
                raise ApiError(400, '窗口不存在或尚未接入')
        return ids

    def _expiry(self, value):
        if value is None:
            return None
        if isinstance(value, bool) or not isinstance(value, int) or value <= int(self.store.now()):
            raise ApiError(400, '有效期必须是未来时间')
        return value

    @staticmethod
    def _view(row):
        return {'id': row['id'], 'name': row['name'], 'permissions': json.loads(row['permissions']),
                'windowIds': json.loads(row['windows_json']) if row['windows_json'] is not None else None,
                'expiresAt': row['expires_at'], 'enabled': bool(row['enabled']), 'revokedAt': row['revoked_at'],
                'createdAt': row['created_at'], 'updatedAt': row['updated_at']}

    @staticmethod
    def _row(db, identifier):
        if not isinstance(identifier, str) or not HEX_ID.fullmatch(identifier):
            raise ApiError(404, '令牌不存在')
        row = db.execute('SELECT * FROM listing_access_tokens WHERE id=?', (identifier,)).fetchone()
        if not row:
            raise ApiError(404, '令牌不存在')
        return row

    def list(self):
        with self.store.connection() as db:
            return [self._view(row) for row in db.execute('SELECT * FROM listing_access_tokens ORDER BY created_at,id')]

    def legacy_list(self):
        with self.store.connection() as db:
            rows = db.execute('SELECT id,name,worker_hash,profile_id,ai_cipher FROM workers WHERE enabled=1 AND ai_cipher IS NOT NULL ORDER BY created_at,id').fetchall()
        return [{'id': row['id'], 'name': row['name'], 'permissions': ['旧接口权限'],
                 'grantVersion': digest(row['ai_cipher'])[:32],
                 'windowIds': [row['id']], 'enabled': True, 'expiresAt': None, 'legacy': True,
                 'paired': bool(row['worker_hash'] and row['profile_id'])}
                for row in rows]

    def legacy_reveal(self, identifier):
        if not isinstance(identifier, str) or not HEX_ID.fullmatch(identifier):
            raise ApiError(404, '令牌不存在')
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT ai_cipher,ai_hash FROM workers WHERE id=? AND enabled=1', (identifier,)).fetchone()
            if not row or not row['ai_cipher']:
                raise ApiError(404, '令牌不存在')
            try:
                secret = self.store.vault.decrypt(row['ai_cipher'].encode('ascii')).decode('ascii')
            except (InvalidToken, UnicodeError, TypeError):
                raise ApiError(500, '令牌读取失败') from None
            if not hmac.compare_digest(digest(secret), row['ai_hash']):
                raise ApiError(500, '令牌校验失败')
            db.execute('INSERT INTO listing_access_events(token_id,action,occurred_at) VALUES(?,?,?)',
                       (identifier, 'legacy_reveal', int(self.store.now())))
        return {'token': secret}

    def create(self, body):
        if not isinstance(body, dict) or 'windowIds' not in body or set(body) - {'name', 'permissions', 'windowIds', 'expiresAt', 'enabled'}:
            raise ApiError(400, '令牌格式无效')
        name = body.get('name')
        if not clean_string(name, 100) or not name.strip():
            raise ApiError(400, '请填写令牌名称')
        permissions = self._permissions(body.get('permissions'))
        expiry = self._expiry(body.get('expiresAt'))
        enabled = body.get('enabled', True)
        if not isinstance(enabled, bool):
            raise ApiError(400, '启用状态无效')
        identifier, secret, now = uuid.uuid4().hex, token('access'), int(self.store.now())
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            windows = self._windows(db, body.get('windowIds'))
            db.execute('INSERT INTO listing_access_tokens VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                       (identifier, digest(secret), self.store.vault.encrypt(secret.encode('ascii')).decode('ascii'),
                        name.strip(), encoded(permissions), encoded(windows) if windows is not None else None,
                        expiry, int(enabled), None, now, now))
            db.execute('INSERT INTO listing_access_events(token_id,action,occurred_at) VALUES(?,?,?)',
                       (identifier, 'create', now))
            row = self._row(db, identifier)
        return {'record': self._view(row), 'token': secret}

    def reveal(self, identifier):
        now = int(self.store.now())
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            row = self._row(db, identifier)
            if row['revoked_at'] is not None:
                raise ApiError(409, '已撤销的令牌不能查看')
            try:
                secret = self.store.vault.decrypt(row['token_cipher'].encode('ascii')).decode('ascii')
            except (InvalidToken, UnicodeError, TypeError):
                raise ApiError(500, '令牌读取失败') from None
            if not hmac.compare_digest(digest(secret), row['token_hash']):
                raise ApiError(500, '令牌校验失败')
            db.execute('INSERT INTO listing_access_events(token_id,action,occurred_at) VALUES(?,?,?)',
                       (identifier, 'reveal', now))
        return {'token': secret}

    def update(self, identifier, body):
        allowed = {'name', 'permissions', 'windowIds', 'expiresAt', 'enabled'}
        if not isinstance(body, dict) or not body or set(body) - allowed:
            raise ApiError(400, '令牌格式无效')
        now = int(self.store.now())
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            row = self._row(db, identifier)
            if row['revoked_at'] is not None:
                raise ApiError(409, '已撤销的令牌不能修改')
            current = self._view(row)
            name = body.get('name', current['name'])
            if not clean_string(name, 100) or not name.strip():
                raise ApiError(400, '请填写令牌名称')
            permissions = self._permissions(body['permissions']) if 'permissions' in body else current['permissions']
            windows = self._windows(db, body['windowIds']) if 'windowIds' in body else current['windowIds']
            expiry = self._expiry(body['expiresAt']) if 'expiresAt' in body else current['expiresAt']
            enabled = body.get('enabled', current['enabled'])
            if not isinstance(enabled, bool):
                raise ApiError(400, '启用状态无效')
            db.execute('UPDATE listing_access_tokens SET name=?,permissions=?,windows_json=?,expires_at=?,enabled=?,updated_at=? WHERE id=?',
                       (name.strip(), encoded(permissions), encoded(windows) if windows is not None else None,
                        expiry, int(enabled), now, identifier))
            db.execute('INSERT INTO listing_access_events(token_id,action,occurred_at) VALUES(?,?,?)',
                       (identifier, 'update', now))
            row = self._row(db, identifier)
        return {'record': self._view(row)}

    def delete_grants(self, body):
        refs = body.get('refs') if isinstance(body, dict) else None
        if (not isinstance(refs, list) or not refs or any(not isinstance(x, str) for x in refs)
                or len(set(refs)) != len(refs) or type(body.get('checkOnly')) is not bool
                or set(body) != {'refs', 'checkOnly'}):
            raise ApiError(400, '授权清单无效')
        absent = []
        with self.store.connection() as db:
            db.execute('BEGIN' if body['checkOnly'] else 'BEGIN IMMEDIATE')
            for ref in refs:
                parts = ref.split(':')
                if HEX_ID.fullmatch(ref):
                    key, action = ref, 'delete'
                    live = db.execute('SELECT 1 FROM listing_access_tokens WHERE id=?', (key,)).fetchone()
                elif (len(parts) == 3 and parts[0] == 'legacy' and HEX_ID.fullmatch(parts[1])
                      and HEX_ID.fullmatch(parts[2])):
                    _, key, version = parts
                    action = 'legacy_delete:' + version
                    row = db.execute('SELECT ai_cipher FROM workers WHERE id=?', (key,)).fetchone()
                    live = row and row['ai_cipher']
                    if live and digest(live)[:32] != version:
                        raise ApiError(409, '窗口授权已更换')
                else:
                    raise ApiError(400, '授权编号无效')
                if not live:
                    accepted = [action] if action == 'delete' else [action, 'legacy_revoke']
                    if not db.execute('SELECT 1 FROM listing_access_events WHERE token_id=? AND action IN (?, ?)',
                                      (key, accepted[0], accepted[-1])).fetchone():
                        raise ApiError(404, '授权不存在')
                    absent.append(ref)
                    continue
                if body['checkOnly']:
                    continue
                if action == 'delete':
                    db.execute('DELETE FROM listing_access_tokens WHERE id=?', (key,))
                    remaining = db.execute('SELECT 1 FROM listing_access_tokens WHERE id=?', (key,)).fetchone()
                else:
                    self._clear_legacy(db, key)
                    remaining = db.execute('SELECT 1 FROM workers WHERE id=? AND ai_cipher IS NOT NULL', (key,)).fetchone()
                if remaining:
                    raise ApiError(409, '授权仍存在')
                db.execute('INSERT INTO listing_access_events(token_id,action,occurred_at) VALUES(?,?,?)',
                           (key, action, int(self.store.now())))
        return {'checked': refs, 'absent': absent} if body['checkOnly'] else {'deleted': refs}

    @staticmethod
    def _clear_legacy(db, identifier):
        db.execute('UPDATE workers SET ai_hash=?,ai_cipher=NULL,pair_hash=NULL,pair_until=NULL WHERE id=?',
                   (digest(token('revoked')), identifier))

    def revoke(self, identifier):
        if not isinstance(identifier, str) or not HEX_ID.fullmatch(identifier):
            raise ApiError(404, '令牌不存在')
        now = int(self.store.now())
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM listing_access_tokens WHERE id=?', (identifier,)).fetchone()
            legacy = db.execute('SELECT id,ai_cipher FROM workers WHERE id=? AND enabled=1', (identifier,)).fetchone()
            if row and legacy and legacy['ai_cipher']:
                raise ApiError(409, '令牌标识冲突，请联系管理员')
            if row and row['revoked_at'] is None:
                db.execute('UPDATE listing_access_tokens SET revoked_at=?,enabled=0,updated_at=? WHERE id=?',
                           (now, now, identifier))
                db.execute('INSERT INTO listing_access_events(token_id,action,occurred_at) VALUES(?,?,?)',
                           (identifier, 'revoke', now))
            elif not row and legacy and legacy['ai_cipher']:
                # A legacy AI credential shares its worker row with the live window.
                # Invalidate only the AI/pair credentials; the worker and its tasks remain.
                self._clear_legacy(db, identifier)
                db.execute('INSERT INTO listing_access_events(token_id,action,occurred_at) VALUES(?,?,?)',
                           (identifier, 'legacy_revoke', now))
            elif not row and not (legacy and db.execute(
                    "SELECT 1 FROM listing_access_events WHERE token_id=? AND action='legacy_revoke'", (identifier,)
                ).fetchone()):
                raise ApiError(404, '令牌不存在')

    def authorize(self, raw, permission, window_id=None):
        if not clean_string(raw, 128):
            raise ApiError(401, '未授权')
        access = None
        if raw.startswith("syai_"):
            from unified_access import unified_access
            access = unified_access(raw)
        now = int(self.store.now())
        with self.store.connection() as db:
            if access is None:
                row = db.execute('SELECT * FROM listing_access_tokens WHERE token_hash=?', (digest(raw),)).fetchone()
                if not row or not row['enabled'] or row['revoked_at'] is not None or (row['expires_at'] is not None and row['expires_at'] <= now):
                    raise ApiError(401, '令牌已失效')
                access = self._view(row)
            if permission not in access['permissions']:
                raise ApiError(403, '没有此操作权限')
            if window_id is None:
                return access
            if not isinstance(window_id, str) or not HEX_ID.fullmatch(window_id):
                raise ApiError(404, '窗口不存在')
            if access['windowIds'] is not None and window_id not in access['windowIds']:
                raise ApiError(403, '没有此窗口权限')
            worker = db.execute('SELECT * FROM workers WHERE id=? AND enabled=1 AND worker_hash IS NOT NULL', (window_id,)).fetchone()
            if not worker:
                raise ApiError(404, '窗口不存在')
            return dict(worker)

    def windows(self, raw):
        access = self.authorize(raw, 'window.read')
        now = int(self.store.now())
        with self.store.connection() as db:
            rows = db.execute('SELECT id,name,last_seen,catalog FROM workers WHERE enabled=1 AND worker_hash IS NOT NULL ORDER BY created_at,id').fetchall()
        return [{'windowId': row['id'], 'name': row['name'],
                 'online': bool(row['last_seen'] and now - row['last_seen'] < 90),
                 'receiptConfigured': self.receipt_ready(row)}
                for row in rows if access['windowIds'] is None or row['id'] in access['windowIds']]

    def receipt_ready(self, row):
        if self.store.closure is None:
            return None
        try:
            base = json.loads(row['catalog']).get('libraryBase')
        except (TypeError, ValueError, AttributeError):
            return False
        return bool(base and self.store.closure.policy.scopes(row['id'], active=True).get(base))
