import test from 'node:test';
import assert from 'node:assert/strict';
import {hasProhibitedMaterial,prohibitedKind,safeSource} from '../server/policy.ts';

// Synthetic values only. Personal details are allowed; security material is not.
test('personal details are allowed',()=>{
  for(const value of ['Reply to someone@example.com','Call 0917-123-4567','Lives at 12 Sample St, Taguig','Diagnosed with asthma in 2020',
    'Salary is 90,000 PHP a month','Flight PR 595 lands 2027-01-06 at 1:25am','Order 1234567890123 shipped','Thread id 18793483997130063',
    'Passport: renew before the next trip','National ID: pending renewal','TIN: not yet issued','Call 0917 123 4567 or 02 8123 4567','Flight PR 595 seat 12A, gate GA12 3456 ROOM'])
    assert.equal(prohibitedKind(value),undefined,value);
  assert.ok(safeSource('https://mail.google.com/mail/?authuser=someone@example.com#all/thread-f:1879348399713006305|msg-f:1879455233782742238'));
});
test('security material is still blocked',()=>{
  const cases:[string,RegExp][]=[
    ['-----BEGIN PRIVATE KEY-----',/private key/],
    ['Authorization: Bearer abcdefghijklmnop',/bearer token/],
    ['sk-ant-'+'a'.repeat(20),/API key/],
    ['ghp_'+'b'.repeat(20),/API key/],
    ['AKIA'+'C'.repeat(16),/API key/],
    ['password: hunter2',/password, code or other secret/],
    ['Recovery phrase: apple banana cherry',/password, code or other secret/],
    ['OTP: 123456',/password, code or other secret/],
    ['backup codes: 1111 2222',/password, code or other secret/],
    ['CVV: 123',/password, code or other secret/],
    ['Card 4111 1111 1111 1111',/card number/],
    ['4111111111111111',/card number/],
    ['Card 4111 1111 1111 1111 01/27',/card number/],
    ['4111111111111111 01/27',/card number/],
    ['Ref 12 4111 1111 1111 1111',/card number/],
    ['TIN: 123456789',/government ID/],
    ['IBAN: GB82 WEST 1234 5698 7654 32',/account number/],
    ['GB82WEST12345698765432',/account number/],
    ['IBAN: DE89 3704 0044 0532 0130 00 for rent',/account number/],
    ['Pay to DE89 3704 0044 0532 0130 00 for rent',/account number/],
    ['Passport: C01X00T47',/government ID/],
    ['TIN: 123 456 789 000',/government ID/],
    ['SSN: 123  45  6789',/government ID/],
    ['IBAN: DE89-3704-0044-0532-0130-00',/account number/],
    ['IBAN: DE00 0000 0000 0000 0000 00\nIBAN: de89 3704 0044 0532 0130 00',/account number/],
    ['Account number: 1234567890',/account number/],
    ['TIN: 123-456-789-000',/government ID/],
    ['123-45-6789',/government ID/],
    ['Passport no: P1234567A',/government ID/],
  ];
  for(const [value,kind] of cases){assert.match(prohibitedKind(value)??'',kind,value);assert.ok(hasProhibitedMaterial(value),value);}
});
