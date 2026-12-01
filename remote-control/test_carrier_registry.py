import concurrent.futures
import tempfile
import unittest
from cryptography.fernet import Fernet
from pathlib import Path

from carrier_registry import CarrierRegistry, RESERVATION_SECONDS
from server import ApiError, Store

PROFILE_A='a'*32
PROFILE_B='b'*32
ACCOUNT='c'*64
CARRIER='d'*64


class CarrierRegistryTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.now=10000
        self.store=Store(Path(self.tmp.name)/'listing.sqlite3',token_key=Fernet.generate_key(),now=lambda:self.now)
        self.registry=CarrierRegistry(self.store,ApiError)
        self.a=self.worker('一',PROFILE_A);self.b=self.worker('二',PROFILE_B)

    def worker(self,name,profile):
        created=self.store.create_worker({'name':name})
        paired=self.store.pair({'pairCode':created['pairCode'],'profileId':profile})
        return self.store.authenticate(paired['workerToken'],'worker')

    def tearDown(self):self.tmp.cleanup()

    @staticmethod
    def claim_args(profile):return {'profileId':profile,'accountHash':ACCOUNT,'carrierHash':CARRIER}

    @staticmethod
    def lease_args(profile,lease):return {'profileId':profile,'accountHash':ACCOUNT,'leaseId':lease}

    def test_two_computers_cannot_reserve_same_carrier(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            rows=list(pool.map(lambda pair:self.registry.claim(*pair),
                [(self.a,self.claim_args(PROFILE_A)),(self.b,self.claim_args(PROFILE_B))]))
        self.assertEqual(sum(row['acquired'] for row in rows),1)

    def test_unstarted_reservation_expires_but_started_write_does_not(self):
        first=self.registry.claim(self.a,self.claim_args(PROFILE_A))['leaseId']
        self.now+=RESERVATION_SECONDS+1
        second=self.registry.claim(self.b,self.claim_args(PROFILE_B))['leaseId']
        with self.assertRaises(ApiError):self.registry.mark_writing(self.a,self.lease_args(PROFILE_A,first))
        self.registry.mark_writing(self.b,self.lease_args(PROFILE_B,second))
        self.now+=RESERVATION_SECONDS*20
        self.assertFalse(self.registry.claim(self.a,self.claim_args(PROFILE_A))['acquired'])
        self.assertFalse(self.registry.release(self.b,{**self.lease_args(PROFILE_B,second),'confirmed':False})['released'])
        self.assertTrue(self.registry.release(self.b,{**self.lease_args(PROFILE_B,second),'confirmed':True})['released'])
        self.assertTrue(self.registry.claim(self.a,self.claim_args(PROFILE_A))['acquired'])

    def test_only_correct_worker_profile_and_account_may_change_reservation(self):
        lease=self.registry.claim(self.a,self.claim_args(PROFILE_A))['leaseId']
        with self.assertRaises(ApiError):self.registry.mark_writing(self.b,self.lease_args(PROFILE_B,lease))
        with self.assertRaises(ApiError):self.registry.mark_writing(self.a,{**self.lease_args(PROFILE_A,lease),'accountHash':'e'*64})
        with self.assertRaises(ApiError):self.registry.mark_writing(self.a,self.lease_args(PROFILE_B,lease))
        self.registry.mark_writing(self.a,self.lease_args(PROFILE_A,lease))
        self.assertTrue(self.registry.release(self.a,{**self.lease_args(PROFILE_A,lease),'confirmed':True})['released'])

    def test_late_old_release_cannot_release_a_new_reservation(self):
        old=self.registry.claim(self.a,self.claim_args(PROFILE_A))['leaseId']
        self.now+=RESERVATION_SECONDS+1
        new=self.registry.claim(self.a,self.claim_args(PROFILE_A))['leaseId']
        self.registry.release(self.a,{**self.lease_args(PROFILE_A,old),'confirmed':True})
        self.assertFalse(self.registry.claim(self.b,self.claim_args(PROFILE_B))['acquired'])
        self.registry.release(self.a,{**self.lease_args(PROFILE_A,new),'confirmed':True})
        self.assertTrue(self.registry.claim(self.b,self.claim_args(PROFILE_B))['acquired'])
