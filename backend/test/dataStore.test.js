import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCustomer,
  createShopkeeper,
  createTransaction,
  deleteCustomer,
  deleteTransaction,
  findCustomer,
  findShopkeeperByPhone,
  initializeDataStore,
  listTransactions,
  updateTransaction,
} from '../services/dataStore.js';

test('customer credit and payments keep outstanding balance consistent', async () => {
  const shopkeeper = await createShopkeeper({ phone: `+91${Date.now()}` });
  const customer = await createCustomer(shopkeeper.id, {
    name: 'Test Customer',
    phone: '+91 90000 00000',
    address: '',
  });
  const credit = await createTransaction(shopkeeper.id, customer, {
    type: 'credit',
    amount: 800,
    transactionDate: '2026-11-27',
    dueDate: '2026-12-27',
    voiceInput: 'Test Customer took groceries worth 800',
    detectedLanguage: 'en',
  });
  assert.equal(credit.customer.balance, 800);

  const rejectedPayment = await createTransaction(shopkeeper.id, credit.customer, {
    type: 'payment',
    amount: 900,
    transactionDate: '2026-11-27',
    dueDate: null,
    voiceInput: 'Test Customer paid 900',
    detectedLanguage: 'en',
  });
  assert.equal(rejectedPayment.error, 'balance_exceeded');

  const payment = await createTransaction(shopkeeper.id, credit.customer, {
    type: 'payment',
    amount: 300,
    transactionDate: '2026-11-27',
    dueDate: null,
    voiceInput: 'Test Customer paid 300',
    detectedLanguage: 'en',
  });
  const savedCustomer = await findCustomer(shopkeeper.id, customer.id);
  assert.equal(payment.customer.balance, 500);
  assert.equal(savedCustomer.totalCredit, 800);
  assert.equal(savedCustomer.totalPaid, 300);
  assert.equal(savedCustomer.balance, 500);
});

test('prevents archiving a customer with an outstanding balance', async () => {
  const shopkeeper = await createShopkeeper({ phone: '+919000000001' });
  const customer = await createCustomer(shopkeeper.id, {
    name: 'Pending Customer',
    phone: '+91 90000 00001',
    address: '',
  });
  await createTransaction(shopkeeper.id, customer, {
    type: 'credit',
    amount: 100,
    transactionDate: '2026-11-27',
    dueDate: '2026-12-27',
    voiceInput: '',
    detectedLanguage: 'unknown',
  });

  assert.equal(await deleteCustomer(shopkeeper.id, customer.id), false);
  assert.ok(await findCustomer(shopkeeper.id, customer.id));
  const pending = await findCustomer(shopkeeper.id, customer.id);
  await createTransaction(shopkeeper.id, pending, {
    type: 'payment',
    amount: 100,
    transactionDate: '2026-11-27',
    dueDate: null,
    voiceInput: '',
    detectedLanguage: 'unknown',
  });
  assert.equal(await deleteCustomer(shopkeeper.id, customer.id), true);
  assert.equal(await findCustomer(shopkeeper.id, customer.id), null);
});

test('editing and deleting transactions recalculate balances without allowing negative balances', async () => {
  const shopkeeper = await createShopkeeper({ phone: '+919000000002' });
  const customer = await createCustomer(shopkeeper.id, {
    name: 'Editable Customer',
    phone: '+91 90000 00002',
    address: '',
  });
  const credit = await createTransaction(shopkeeper.id, customer, {
    type: 'credit',
    amount: 800,
    transactionDate: '2026-11-27',
    dueDate: '2026-12-27',
    voiceInput: 'Editable Customer took groceries worth 800',
    detectedLanguage: 'en',
  });
  const payment = await createTransaction(shopkeeper.id, credit.customer, {
    type: 'payment',
    amount: 300,
    transactionDate: '2026-11-28',
    dueDate: null,
    voiceInput: 'Editable Customer paid 300',
    detectedLanguage: 'en',
  });

  const rejectedEdit = await updateTransaction(shopkeeper.id, credit.transaction.id, {
    type: 'credit',
    amount: 200,
    transactionDate: '2026-11-27',
    dueDate: '2026-12-27',
    voiceInput: 'Edited credit',
    detectedLanguage: 'en',
  });
  assert.equal(rejectedEdit.error, 'balance_exceeded');
  assert.equal((await findCustomer(shopkeeper.id, customer.id)).balance, 500);

  const edited = await updateTransaction(shopkeeper.id, credit.transaction.id, {
    type: 'credit',
    amount: 1000,
    transactionDate: '2026-11-27',
    dueDate: '2026-12-30',
    voiceInput: 'Edited credit',
    detectedLanguage: 'en',
  });
  assert.equal(edited.customer.balance, 700);
  assert.equal(edited.customer.totalCredit, 1000);
  assert.equal(edited.customer.totalPaid, 300);
  assert.equal(edited.customer.dueDate, '2026-12-30');

  assert.equal((await deleteTransaction(shopkeeper.id, credit.transaction.id)).error, 'balance_exceeded');
  assert.equal(await deleteTransaction(shopkeeper.id, payment.transaction.id), true);
  assert.equal((await findCustomer(shopkeeper.id, customer.id)).balance, 1000);
  assert.equal(await deleteTransaction(shopkeeper.id, credit.transaction.id), true);
  const settledCustomer = await findCustomer(shopkeeper.id, customer.id);
  assert.equal(settledCustomer.balance, 0);
  assert.equal(settledCustomer.totalCredit, 0);
  assert.equal(settledCustomer.totalPaid, 0);
  assert.equal(settledCustomer.dueDate, null);
  assert.equal((await listTransactions(shopkeeper.id, customer.id)).length, 0);
});

test('local data survives reinitializing the development data store', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'apna-khata-data-'));
  const filePath = join(directory, 'local-store.json');
  try {
    await initializeDataStore(filePath);
    const shopkeeper = await createShopkeeper({ phone: '+919000000003', preferredLanguage: 'te' });
    const customer = await createCustomer(shopkeeper.id, {
      name: 'Persistent Customer',
      phone: '+91 90000 00003',
      address: '',
    });
    await createTransaction(shopkeeper.id, customer, {
      type: 'credit',
      amount: 450,
      transactionDate: '2026-11-30',
      dueDate: '2026-12-30',
      voiceInput: 'Persistent Customer took groceries worth 450',
      detectedLanguage: 'en',
    });

    await initializeDataStore(filePath);

    const restoredShopkeeper = await findShopkeeperByPhone(shopkeeper.phone);
    const restoredCustomer = await findCustomer(shopkeeper.id, customer.id);
    const restoredTransactions = await listTransactions(shopkeeper.id, customer.id);
    assert.equal(restoredShopkeeper.id, shopkeeper.id);
    assert.equal(restoredShopkeeper.preferredLanguage, 'te');
    assert.equal(restoredCustomer.balance, 450);
    assert.equal(restoredTransactions.length, 1);
    assert.equal(restoredTransactions[0].amount, 450);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
