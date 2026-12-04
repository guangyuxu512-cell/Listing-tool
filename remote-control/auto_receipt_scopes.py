"""Receipt scopes learned from explicitly trusted listing installations."""
from __future__ import annotations

import hmac
from cryptography.fernet import InvalidToken
from relay_contract import digest
from receipt_contract import SHOP_ID, matches


class AutoReceiptScopes:
    def __init__(self, store, policy):
        self.store, self.policy = store, policy
        with store.connection() as db:
            db.execute('''CREATE TABLE IF NOT EXISTS listing_automatic_receipt_scopes (
                worker_id TEXT NOT NULL, installation_id TEXT NOT NULL, anchor_worker_id TEXT NOT NULL,
                library_base TEXT NOT NULL, shop_id TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
                PRIMARY KEY(worker_id, library_base, shop_id)
            )''')

    def _matches_cipher(self, cipher, hashed):
        if not cipher or not hashed:
            return False
        try:
            secret = self.store.vault.decrypt(cipher.encode('ascii')).decode('ascii')
        except (InvalidToken, UnicodeError, TypeError):
            return False
        return hmac.compare_digest(digest(secret), hashed)

    def _trusted(self, db, worker_id):
        row = db.execute('''SELECT i.installation_id,inst.anchor_worker_id,
                    w.enabled AS enabled,w.worker_hash AS worker_hash,i.worker_cipher AS worker_cipher,
                    w.profile_id AS current_profile,i.profile_id AS expected_profile,
                    anchor.enabled AS anchor_enabled,anchor.worker_hash AS anchor_hash,
                    ai.worker_cipher AS anchor_cipher,anchor.profile_id AS current_anchor_profile,
                    ai.profile_id AS expected_anchor_profile
                FROM listing_installation_windows i
                JOIN listing_installations inst ON inst.id=i.installation_id
                JOIN workers w ON w.id=i.worker_id
                JOIN workers anchor ON anchor.id=inst.anchor_worker_id
                JOIN listing_installation_windows ai ON ai.installation_id=i.installation_id AND ai.worker_id=inst.anchor_worker_id
                WHERE i.worker_id=?''', (worker_id,)).fetchone()
        if (not row or row['anchor_worker_id'] not in self.policy.auto_anchors or
            not row['enabled'] or not row['anchor_enabled'] or
            row['current_profile'] != row['expected_profile'] or
            row['current_anchor_profile'] != row['expected_anchor_profile'] or
            not self._matches_cipher(row['worker_cipher'], row['worker_hash']) or
            not self._matches_cipher(row['anchor_cipher'], row['anchor_hash'])):
            return None
        return row

    def sync(self, db, worker_id, catalog):
        trusted = self._trusted(db, worker_id)
        if not trusted:
            return
        base = catalog.get('libraryBase')
        if not base:
            return  # Old clients must not erase the current scopes.
        db.execute('UPDATE listing_automatic_receipt_scopes SET active=0 WHERE worker_id=?', (worker_id,))
        if base not in self.policy.workers.get(trusted['anchor_worker_id'], {}):
            return
        for shop in catalog.get('shops', []):
            if not shop.get('enabled') or not matches(SHOP_ID, shop.get('id')):
                continue
            db.execute('''INSERT INTO listing_automatic_receipt_scopes
                       (worker_id,installation_id,anchor_worker_id,library_base,shop_id,active)
                       VALUES(?,?,?,?,?,1) ON CONFLICT(worker_id,library_base,shop_id)
                       DO UPDATE SET active=1''',
                       (worker_id, trusted['installation_id'], trusted['anchor_worker_id'], base, shop['id']))

    def allows(self, worker_id, base, shop, *, active):
        with self.store.connection() as db:
            if not self._trusted(db, worker_id):
                return False
            row = db.execute('''SELECT active FROM listing_automatic_receipt_scopes
                                WHERE worker_id=? AND library_base=? AND shop_id=?''',
                             (worker_id, base, shop)).fetchone()
            return bool(row and (not active or row['active']))

    def scopes(self, worker_id, *, active=False):
        with self.store.connection() as db:
            if active and not self._trusted(db, worker_id):
                return {}
            rows = db.execute('''SELECT anchor_worker_id,library_base,shop_id FROM listing_automatic_receipt_scopes
                                 WHERE worker_id=? AND (?=0 OR active=1)''', (worker_id, int(active))).fetchall()
        scopes = {}
        for row in rows:
            if row['anchor_worker_id'] not in self.policy.auto_anchors:
                continue
            scopes.setdefault(row['library_base'], set()).add(row['shop_id'])
        return scopes

    def children(self, authorized_anchors):
        permitted = set(authorized_anchors) & self.policy.auto_anchors
        if not permitted:
            return set()
        with self.store.connection() as db:
            rows = db.execute('''SELECT DISTINCT worker_id,anchor_worker_id
                                 FROM listing_automatic_receipt_scopes''').fetchall()
        return {row['worker_id'] for row in rows if row['anchor_worker_id'] in permitted}
