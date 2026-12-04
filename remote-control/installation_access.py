"""Automatic per-profile enrollment for an already trusted installation."""
from __future__ import annotations

import hmac
import re
import uuid

from cryptography.fernet import InvalidToken
from relay_contract import ApiError, HEX_ID, clean_string, digest, token


def create_tables(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS listing_installations (
            id TEXT PRIMARY KEY, anchor_worker_id TEXT NOT NULL UNIQUE REFERENCES workers(id),
            token_hash TEXT NOT NULL UNIQUE, token_cipher TEXT NOT NULL, created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS listing_installation_windows (
            installation_id TEXT NOT NULL REFERENCES listing_installations(id),
            profile_id TEXT NOT NULL, worker_id TEXT NOT NULL UNIQUE REFERENCES workers(id),
            account_key TEXT NOT NULL, worker_cipher TEXT NOT NULL, created_at INTEGER NOT NULL,
            PRIMARY KEY(installation_id,profile_id)
        );
    ''')


class InstallationAccess:
    def __init__(self, store):
        self.store = store

    def _decrypt(self, cipher, expected):
        try:
            value = self.store.vault.decrypt(cipher.encode('ascii')).decode('ascii')
        except (InvalidToken, TypeError, UnicodeError):
            raise ApiError(500, '设备凭据无法读取') from None
        if not hmac.compare_digest(digest(value), expected):
            raise ApiError(500, '设备凭据校验失败')
        return value

    def _installation(self, db, installation_id, raw):
        if not clean_string(raw, 128) or not raw.startswith('lst_installation_'):
            raise ApiError(401, '设备未授权')
        install = db.execute('SELECT * FROM listing_installations WHERE id=? AND token_hash=?',
                             (installation_id, digest(raw))).fetchone()
        if not install:
            raise ApiError(401, '设备未授权')
        anchor = db.execute('''SELECT w.enabled,w.worker_hash,w.profile_id,i.profile_id AS expected_profile,i.worker_cipher
                               FROM listing_installation_windows i JOIN workers w ON w.id=i.worker_id
                               WHERE i.installation_id=? AND i.worker_id=?''',
                            (installation_id, install['anchor_worker_id'])).fetchone()
        if not anchor or not anchor['enabled'] or not anchor['worker_hash'] or anchor['profile_id'] != anchor['expected_profile']:
            raise ApiError(409, '设备原窗口绑定不可用')
        try:
            self._decrypt(anchor['worker_cipher'], anchor['worker_hash'])
        except ApiError:
            raise ApiError(409, '设备原窗口绑定已变化') from None
        return install

    def bootstrap(self, worker, raw_worker_token, body):
        if not isinstance(body, dict) or set(body) != {'installationId', 'profileId', 'accountKey'}:
            raise ApiError(400, '设备信息无效')
        installation_id, profile_id, account_key = body['installationId'], body['profileId'], body['accountKey']
        if not isinstance(installation_id, str) or not HEX_ID.fullmatch(installation_id):
            raise ApiError(400, '设备标识无效')
        if not isinstance(account_key, str) or not re.fullmatch(r'[a-f0-9]{64}', account_key):
            raise ApiError(400, '账号标识无效')
        now = int(self.store.now())
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            current = self.store._check_worker(db, worker, profile_id)
            row = db.execute('SELECT * FROM listing_installations WHERE id=? OR anchor_worker_id=?',
                             (installation_id, current['id'])).fetchone()
            if row:
                if row['id'] != installation_id or row['anchor_worker_id'] != current['id']:
                    raise ApiError(409, '设备绑定不一致')
                anchor = db.execute('SELECT account_key FROM listing_installation_windows WHERE installation_id=? AND worker_id=?',
                                    (installation_id, current['id'])).fetchone()
                if not anchor or anchor['account_key'] != account_key:
                    raise ApiError(409, '设备原账号已变化')
                secret = self._decrypt(row['token_cipher'], row['token_hash'])
            else:
                secret = token('installation')
                db.execute('INSERT INTO listing_installations(id,anchor_worker_id,token_hash,token_cipher,created_at) VALUES(?,?,?,?,?)',
                           (installation_id, current['id'], digest(secret),
                            self.store.vault.encrypt(secret.encode('ascii')).decode('ascii'), now))
                db.execute('INSERT INTO listing_installation_windows(installation_id,profile_id,worker_id,account_key,worker_cipher,created_at) VALUES(?,?,?,?,?,?)',
                           (installation_id, profile_id, current['id'], account_key,
                            self.store.vault.encrypt(raw_worker_token.encode('ascii')).decode('ascii'), now))
        return {'installationId': installation_id, 'installationToken': secret}

    def register(self, raw, body):
        if not clean_string(raw, 128) or not raw.startswith('lst_installation_'):
            raise ApiError(401, '设备未授权')
        if not isinstance(body, dict) or set(body) != {'installationId', 'profileId', 'accountKey', 'name'}:
            raise ApiError(400, '窗口信息无效')
        installation_id, profile_id, account_key, name = body['installationId'], body['profileId'], body['accountKey'], body['name']
        if not isinstance(installation_id, str) or not HEX_ID.fullmatch(installation_id):
            raise ApiError(400, '设备标识无效')
        if not isinstance(profile_id, str) or not HEX_ID.fullmatch(profile_id):
            raise ApiError(400, '浏览器标识无效')
        if not isinstance(account_key, str) or not re.fullmatch(r'[a-f0-9]{64}', account_key):
            raise ApiError(400, '账号标识无效')
        if not clean_string(name, 80) or not name.strip():
            raise ApiError(400, '窗口名称无效')
        now = int(self.store.now())
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            self._installation(db, installation_id, raw)
            existing = db.execute('''SELECT w.*,i.worker_cipher,i.account_key FROM listing_installation_windows i
                                     JOIN workers w ON w.id=i.worker_id
                                     WHERE i.installation_id=? AND i.profile_id=?''',
                                  (installation_id, profile_id)).fetchone()
            if existing:
                if (not existing['enabled'] or not existing['worker_hash'] or existing['profile_id'] != profile_id
                        or existing['account_key'] != account_key):
                    raise ApiError(409, '原窗口绑定不可用')
                worker_id = existing['id']
                worker_token = self._decrypt(existing['worker_cipher'], existing['worker_hash'])
            else:
                worker_id, worker_token = uuid.uuid4().hex, token('worker')
                # New windows are accessed through scoped AI tokens, not an implicit legacy AI credential.
                db.execute('''INSERT INTO workers(id,name,ai_hash,ai_cipher,worker_hash,profile_id,created_at)
                              VALUES(?,?,?,?,?,?,?)''',
                           (worker_id, name.strip(), digest(token('unused')), None, digest(worker_token), profile_id, now))
                db.execute('INSERT INTO listing_installation_windows(installation_id,profile_id,worker_id,account_key,worker_cipher,created_at) VALUES(?,?,?,?,?,?)',
                           (installation_id, profile_id, worker_id, account_key,
                            self.store.vault.encrypt(worker_token.encode('ascii')).decode('ascii'), now))
        return {'workerId': worker_id, 'profileId': profile_id, 'workerToken': worker_token}

    def adopt(self, worker, raw_worker_token, body):
        """Add an already paired window without rotating its existing credentials."""
        if not isinstance(body, dict) or set(body) != {'installationId', 'installationToken', 'profileId', 'accountKey'}:
            raise ApiError(400, '窗口信息无效')
        installation_id, profile_id, account_key = body['installationId'], body['profileId'], body['accountKey']
        if not isinstance(installation_id, str) or not HEX_ID.fullmatch(installation_id):
            raise ApiError(400, '设备标识无效')
        if not isinstance(account_key, str) or not re.fullmatch(r'[a-f0-9]{64}', account_key):
            raise ApiError(400, '账号标识无效')
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            self._installation(db, installation_id, body['installationToken'])
            current = self.store._check_worker(db, worker, profile_id)
            old = db.execute('''SELECT * FROM listing_installation_windows
                                WHERE worker_id=? OR (installation_id=? AND profile_id=?)''',
                             (current['id'], installation_id, profile_id)).fetchone()
            if old:
                if (old['installation_id'] != installation_id or old['worker_id'] != current['id'] or
                    old['profile_id'] != profile_id or old['account_key'] != account_key):
                    raise ApiError(409, '原窗口绑定不一致')
                self._decrypt(old['worker_cipher'], current['worker_hash'])
            else:
                db.execute('''INSERT INTO listing_installation_windows
                              (installation_id,profile_id,worker_id,account_key,worker_cipher,created_at)
                              VALUES(?,?,?,?,?,?)''',
                           (installation_id, profile_id, current['id'], account_key,
                            self.store.vault.encrypt(raw_worker_token.encode('ascii')).decode('ascii'), int(self.store.now())))
        return {'workerId': current['id'], 'profileId': profile_id}
