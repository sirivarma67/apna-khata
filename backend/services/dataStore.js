import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import User from '../models/User.js';
import Shopkeeper from '../models/Shopkeeper.js';
import Customer from '../models/Customer.js';
import Transaction from '../models/Transaction.js';

const defaultLocalDataPath = fileURLToPath(new URL('../data/local-store.json', import.meta.url));
const memory = {
  shopkeepers: new Map(),
  customers: new Map(),
  transactions: new Map(),
};
let localDataPath = null;
let persistenceQueue = Promise.resolve();

export async function initializeDataStore(filePath) {
  localDataPath = resolve(filePath || process.env.LOCAL_DATA_FILE || defaultLocalDataPath);
  persistenceQueue = Promise.resolve();

  let contents;
  try {
    contents = await readFile(localDataPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    memory.shopkeepers.clear();
    memory.customers.clear();
    memory.transactions.clear();
    return;
  }

  let snapshot;
  try {
    snapshot = JSON.parse(contents);
  } catch (error) {
    throw new Error(`Local data store is invalid JSON: ${localDataPath}.`, { cause: error });
  }
  if (
    snapshot?.version !== 1
    || !Array.isArray(snapshot.shopkeepers)
    || !Array.isArray(snapshot.customers)
    || !Array.isArray(snapshot.transactions)
  ) {
    throw new Error(`Local data store has an unsupported format: ${localDataPath}.`);
  }

  const loadRecords = (records, collection) => {
    collection.clear();
    for (const record of records) {
      if (!record || typeof record.id !== 'string' || collection.has(record.id)) {
        throw new Error(`Local data store contains an invalid or duplicate record: ${localDataPath}.`);
      }
      collection.set(record.id, record);
    }
  };
  loadRecords(snapshot.shopkeepers, memory.shopkeepers);
  loadRecords(snapshot.customers, memory.customers);
  loadRecords(snapshot.transactions, memory.transactions);
}

function persistLocalData() {
  if (!localDataPath) return Promise.resolve();
  const snapshot = JSON.stringify({
    version: 1,
    shopkeepers: Array.from(memory.shopkeepers.values()),
    customers: Array.from(memory.customers.values()),
    transactions: Array.from(memory.transactions.values()),
  });
  const temporaryPath = `${localDataPath}.${process.pid}.tmp`;
  persistenceQueue = persistenceQueue.then(async () => {
    await mkdir(dirname(localDataPath), { recursive: true });
    await writeFile(temporaryPath, snapshot, 'utf8');
    await rename(temporaryPath, localDataPath);
  });
  return persistenceQueue;
}

function isMongo() {
  if (mongoose.connection.readyState === 1) return true;
  if (process.env.MONGODB_URI) {
    throw new Error('MongoDB is unavailable. Refusing to read or write volatile data.');
  }
  return false;
}
function plain(record) {
  if (!record) return null;
  const value = typeof record.toObject === 'function' ? record.toObject() : record;
  const { _id, __v, ...fields } = value;
  return { ...fields, id: String(_id ?? value.id) };
}

function shopkeeperPlain(record) {
  const result = plain(record);
  if (!result) return null;
  return {
    ...result,
    phone: result.phoneNumber || result.phone || '',
    ownerName: result.name ?? result.ownerName ?? '',
  };
}

function customerPlain(record) {
  const result = plain(record);
  if (result) {
    result.shopkeeperId = String(result.ownerId || result.shopkeeperId);
    result.ownerId = String(result.ownerId || result.shopkeeperId);
    result.name = result.customerName || result.name || '';
    result.phone = result.phoneNumber || result.phone || '';
    result.balance = result.outstandingBalance ?? result.balance ?? 0;
  }
  return result;
}

function transactionPlain(record) {
  const result = plain(record);
  if (result) {
    result.shopkeeperId = String(result.shopkeeperId);
    result.ownerId = String(result.ownerId || result.shopkeeperId);
    result.customerId = String(result.customerId);
  }
  return result;
}

function customerLedgerSummary(transactions) {
  const totalCredit = transactions
    .filter((transaction) => transaction.type === 'credit')
    .reduce((total, transaction) => total + transaction.amount, 0);
  const totalPaid = transactions
    .filter((transaction) => transaction.type === 'payment')
    .reduce((total, transaction) => total + transaction.amount, 0);
  const newestFirst = (left, right) => (
    new Date(right.transactionDate).getTime() - new Date(left.transactionDate).getTime()
    || new Date(right.createdAt || 0).getTime() - new Date(left.createdAt || 0).getTime()
  );
  const latestCredit = transactions
    .filter((transaction) => transaction.type === 'credit')
    .sort(newestFirst)[0];
  const latestTransaction = [...transactions].sort((left, right) => (
    new Date(right.createdAt || right.transactionDate).getTime()
    - new Date(left.createdAt || left.transactionDate).getTime()
  ))[0];
  return {
    balance: totalCredit - totalPaid,
    outstandingBalance: totalCredit - totalPaid,
    totalCredit,
    totalPaid,
    dueDate: latestCredit?.dueDate || null,
    lastTransactionAt: latestTransaction?.createdAt || null,
  };
}

function phoneCandidates(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  const values = new Set([phone, digits, digits ? `+${digits}` : '']);
  if (digits.startsWith('91') && digits.length === 12) values.add(digits.slice(2));
  if (digits.length === 10) values.add(`+91${digits}`);
  return Array.from(values).filter(Boolean);
}

async function migrateLegacyData(ownerId) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await Customer.updateMany(
        { shopkeeperId: ownerId, ownerId: { $exists: false } },
        [{
          $set: {
            ownerId: '$shopkeeperId',
            customerName: { $ifNull: ['$customerName', '$name'] },
            name: { $ifNull: ['$name', '$customerName'] },
            phoneNumber: { $ifNull: ['$phoneNumber', '$phone'] },
            phone: { $ifNull: ['$phone', '$phoneNumber'] },
            outstandingBalance: { $ifNull: ['$outstandingBalance', '$balance'] },
          },
        }],
        { session },
      );
      await Transaction.updateMany(
        { shopkeeperId: ownerId, ownerId: { $exists: false } },
        [{ $set: { ownerId: '$shopkeeperId' } }],
        { session },
      );
    });
  } finally {
    await session.endSession();
  }
}

export async function findShopkeeperByPhone(phone) {
  if (isMongo()) {
    let user = await User.findOne({ phoneNumber: { $in: phoneCandidates(phone) } }).lean();
    if (!user) {
      const legacyShopkeeper = await Shopkeeper.findOne({ phone: { $in: phoneCandidates(phone) } }).lean();
      if (!legacyShopkeeper) return null;
      try {
        user = await User.findOneAndUpdate(
          { _id: legacyShopkeeper._id },
          {
            $setOnInsert: {
              _id: legacyShopkeeper._id,
              phoneNumber: phone,
              name: legacyShopkeeper.ownerName || '',
              shopName: legacyShopkeeper.shopName || '',
              preferredLanguage: legacyShopkeeper.preferredLanguage || 'en',
            },
          },
          { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true },
        ).lean();
      } catch (error) {
        if (error.code !== 11000) throw error;
        user = await User.findOne({ phoneNumber: { $in: phoneCandidates(phone) } }).lean();
        if (!user) throw error;
      }
    }
    const [legacyCustomers, legacyTransactions] = await Promise.all([
      Customer.exists({ shopkeeperId: user._id, ownerId: { $exists: false } }),
      Transaction.exists({ shopkeeperId: user._id, ownerId: { $exists: false } }),
    ]);
    if (legacyCustomers || legacyTransactions) await migrateLegacyData(user._id);
    return shopkeeperPlain(user);
  }
  return Array.from(memory.shopkeepers.values()).find((shopkeeper) => shopkeeper.phone === phone) || null;
}

export async function getShopkeeperById(id) {
  if (isMongo()) {
    if (!mongoose.isValidObjectId(id)) return null;
    return shopkeeperPlain(await User.findById(id).lean());
  }
  return memory.shopkeepers.get(id) || null;
}

export async function createShopkeeper(profile) {
  if (isMongo()) {
    const updates = {
      name: profile.ownerName || '',
      shopName: profile.shopName || '',
      preferredLanguage: profile.preferredLanguage || 'en',
    };
    let user;
    try {
      user = await User.findOneAndUpdate(
        { phoneNumber: profile.phone },
        { $setOnInsert: { phoneNumber: profile.phone, ...updates } },
        { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true },
      ).lean();
    } catch (error) {
      if (error.code !== 11000) throw error;
      user = await User.findOne({ phoneNumber: profile.phone }).lean();
      if (!user) throw error;
    }
    return shopkeeperPlain(user);
  }
  const shopkeeper = { ...profile, id: randomUUID(), createdAt: new Date(), updatedAt: new Date() };
  memory.shopkeepers.set(shopkeeper.id, shopkeeper);
  await persistLocalData();
  return shopkeeper;
}

export async function updateShopkeeper(id, updates) {
  if (isMongo()) {
    const mongoUpdates = {};
    if (updates.ownerName !== undefined) mongoUpdates.name = updates.ownerName;
    if (updates.shopName !== undefined) mongoUpdates.shopName = updates.shopName;
    if (updates.preferredLanguage !== undefined) mongoUpdates.preferredLanguage = updates.preferredLanguage;
    const shopkeeper = await User.findByIdAndUpdate(id, mongoUpdates, { new: true, runValidators: true }).lean();
    return shopkeeperPlain(shopkeeper);
  }
  const shopkeeper = memory.shopkeepers.get(id);
  if (!shopkeeper) return null;
  Object.assign(shopkeeper, updates, { updatedAt: new Date() });
  await persistLocalData();
  return shopkeeper;
}

export async function createCustomer(shopkeeperId, data) {
  if (isMongo()) {
    return customerPlain(await Customer.create({
      ownerId: shopkeeperId,
      shopkeeperId,
      customerName: data.name,
      name: data.name,
      phoneNumber: data.phone || '',
      phone: data.phone || '',
      address: data.address || '',
      outstandingBalance: 0,
      balance: 0,
    }));
  }
  const customer = {
    ...data,
    shopkeeperId,
    balance: 0,
    totalCredit: 0,
    totalPaid: 0,
    dueDate: null,
    lastTransactionAt: null,
    archivedAt: null,
    id: randomUUID(),
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  memory.customers.set(customer.id, customer);
  await persistLocalData();
  return customer;
}

export async function listCustomers(shopkeeperId, query = '') {
  if (isMongo()) {
    const filter = { ownerId: shopkeeperId, archivedAt: null };
    const normalizedQuery = String(query || '').trim();
    if (normalizedQuery) {
      const escaped = normalizedQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { customerName: { $regex: escaped, $options: 'i' } },
        { phoneNumber: { $regex: escaped, $options: 'i' } },
        { address: { $regex: escaped, $options: 'i' } },
      ];
    }
    const customers = await Customer.find(filter).sort({ customerName: 1 }).lean();
    return customers.map(customerPlain);
  }
  return Array.from(memory.customers.values())
    .filter((customer) => {
      if (customer.shopkeeperId !== shopkeeperId || customer.archivedAt) return false;
      const normalizedQuery = String(query || '').trim().toLocaleLowerCase();
      if (!normalizedQuery) return true;
      return `${customer.name} ${customer.phone} ${customer.address || ''}`
        .toLocaleLowerCase()
        .includes(normalizedQuery);
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

export async function findCustomer(shopkeeperId, customerId) {
  if (isMongo()) {
    if (!mongoose.isValidObjectId(customerId)) return null;
    return customerPlain(await Customer.findOne({ _id: customerId, ownerId: shopkeeperId, archivedAt: null }).lean());
  }
  const customer = memory.customers.get(customerId);
  return customer?.shopkeeperId === shopkeeperId && !customer.archivedAt ? customer : null;
}

export async function updateCustomer(shopkeeperId, customerId, updates) {
  if (isMongo()) {
    if (!mongoose.isValidObjectId(customerId)) return null;
    const mongoUpdates = { ...updates };
    if (updates.name !== undefined) {
      mongoUpdates.customerName = updates.name;
    }
    if (updates.phone !== undefined) {
      mongoUpdates.phoneNumber = updates.phone;
    }
    return customerPlain(await Customer.findOneAndUpdate(
      { _id: customerId, ownerId: shopkeeperId, archivedAt: null },
      mongoUpdates,
      { new: true, runValidators: true },
    ).lean());
  }
  const customer = await findCustomer(shopkeeperId, customerId);
  if (!customer) return null;
  Object.assign(customer, updates, { updatedAt: new Date() });
  await persistLocalData();
  return customer;
}

export async function deleteCustomer(shopkeeperId, customerId) {
  if (isMongo()) {
    if (!mongoose.isValidObjectId(customerId)) return false;
    const session = await mongoose.startSession();
    let deleted = false;
    try {
      await session.withTransaction(async () => {
        deleted = false;
        const customer = await Customer.findOne({ _id: customerId, ownerId: shopkeeperId }).session(session).lean();
        if (!customer || (customer.outstandingBalance ?? customer.balance ?? 0) > 0) return;
        await Transaction.deleteMany({ ownerId: shopkeeperId, customerId }, { session });
        const result = await Customer.deleteOne({ _id: customerId, ownerId: shopkeeperId }, { session });
        if (result.deletedCount !== 1) {
          const error = new Error('The customer changed while it was being deleted.');
          error.code = 'CUSTOMER_DELETE_CONFLICT';
          throw error;
        }
        deleted = true;
      });
      return deleted;
    } catch (error) {
      if (error.code === 'CUSTOMER_DELETE_CONFLICT') return false;
      throw error;
    } finally {
      await session.endSession();
    }
  }
  const customer = await findCustomer(shopkeeperId, customerId);
  if (!customer || customer.balance > 0) return false;
  memory.customers.delete(customerId);
  for (const [transactionId, transaction] of memory.transactions) {
    if (transaction.customerId === customerId && transaction.shopkeeperId === shopkeeperId) {
      memory.transactions.delete(transactionId);
    }
  }
  await persistLocalData();
  return true;
}

export async function listTransactions(shopkeeperId, customerId) {
  if (isMongo()) {
    const activeCustomers = await Customer.find({ ownerId: shopkeeperId, archivedAt: null }).distinct('_id');
    const query = { ownerId: shopkeeperId, customerId: customerId || { $in: activeCustomers } };
    const records = await Transaction.find(query)
      .sort({ transactionDate: -1, createdAt: -1 })
      .populate('customerId', 'customerName name')
      .lean();
    return records.map((record) => {
      const customerName = record.customerId?.customerName || record.customerId?.name || '';
      const result = transactionPlain({ ...record, customerId: record.customerId?._id });
      return { ...result, customerName };
    });
  }
  const activeCustomerIds = new Set(
    Array.from(memory.customers.values())
      .filter((customer) => customer.shopkeeperId === shopkeeperId && !customer.archivedAt)
      .map((customer) => customer.id),
  );
  return Array.from(memory.transactions.values())
    .filter((transaction) => transaction.shopkeeperId === shopkeeperId
      && activeCustomerIds.has(transaction.customerId)
      && (!customerId || transaction.customerId === customerId))
    .sort((left, right) => (
      new Date(right.transactionDate) - new Date(left.transactionDate)
      || new Date(right.createdAt || 0) - new Date(left.createdAt || 0)
    ))
    .map((transaction) => ({
      ...transaction,
      customerName: memory.customers.get(transaction.customerId)?.name || '',
    }));
}

export async function updateTransaction(shopkeeperId, transactionId, updates) {
  if (isMongo()) {
    if (!mongoose.isValidObjectId(transactionId)) return null;
    const session = await mongoose.startSession();
    let result = null;
    try {
      await session.withTransaction(async () => {
        result = null;
        const record = await Transaction.findOneAndUpdate(
          { _id: transactionId, ownerId: shopkeeperId },
          { $set: { ...updates, description: updates.voiceInput || '' } },
          { new: true, runValidators: true, session },
        ).lean();
        if (!record) return;
        const transactions = await Transaction.find({
          ownerId: shopkeeperId,
          customerId: record.customerId,
        }).session(session).lean();
        const summary = customerLedgerSummary(transactions);
        if (summary.balance < 0) {
          const error = new Error('The edited transaction would make the customer balance negative.');
          error.code = 'BALANCE_EXCEEDED';
          throw error;
        }
        const customer = await Customer.findOneAndUpdate(
          { _id: record.customerId, ownerId: shopkeeperId, archivedAt: null },
          { $set: summary },
          { new: true, runValidators: true, session },
        ).lean();
        if (!customer) {
          const error = new Error('The transaction customer was not found.');
          error.code = 'TRANSACTION_NOT_FOUND';
          throw error;
        }
        const plainCustomer = customerPlain(customer);
        result = {
          transaction: { ...transactionPlain(record), customerName: plainCustomer.name },
          customer: plainCustomer,
        };
      });
      return result;
    } catch (error) {
      if (error.code === 'BALANCE_EXCEEDED') return { error: 'balance_exceeded' };
      if (error.code === 'TRANSACTION_NOT_FOUND') return null;
      throw error;
    } finally {
      await session.endSession();
    }
  }

  const transaction = memory.transactions.get(transactionId);
  if (!transaction || transaction.shopkeeperId !== shopkeeperId) return null;
  const customer = await findCustomer(shopkeeperId, transaction.customerId);
  if (!customer) return null;
  const updatedTransaction = {
    ...transaction,
    ...updates,
    dueDate: updates.type === 'credit' ? updates.dueDate : null,
    description: updates.voiceInput || '',
    updatedAt: new Date(),
  };
  const transactions = Array.from(memory.transactions.values())
    .map((record) => (record.id === transactionId ? updatedTransaction : record))
    .filter((record) => record.shopkeeperId === shopkeeperId && record.customerId === customer.id);
  const summary = customerLedgerSummary(transactions);
  if (summary.balance < 0) return { error: 'balance_exceeded' };
  memory.transactions.set(transactionId, updatedTransaction);
  const updatedCustomer = { ...customer, ...summary, updatedAt: new Date() };
  memory.customers.set(customer.id, updatedCustomer);
  await persistLocalData();
  return {
    transaction: { ...updatedTransaction, customerName: customer.name },
    customer: updatedCustomer,
  };
}

export async function deleteTransaction(shopkeeperId, transactionId) {
  if (isMongo()) {
    if (!mongoose.isValidObjectId(transactionId)) return false;
    const session = await mongoose.startSession();
    let deleted = false;
    try {
      await session.withTransaction(async () => {
        deleted = false;
        const record = await Transaction.findOne({ _id: transactionId, ownerId: shopkeeperId }).session(session).lean();
        if (!record) return;
        const transactions = await Transaction.find({
          ownerId: shopkeeperId,
          customerId: record.customerId,
          _id: { $ne: record._id },
        }).session(session).lean();
        const summary = customerLedgerSummary(transactions);
        if (summary.balance < 0) {
          const error = new Error('Deleting this transaction would make the customer balance negative.');
          error.code = 'BALANCE_EXCEEDED';
          throw error;
        }
        const customer = await Customer.findOneAndUpdate(
          { _id: record.customerId, ownerId: shopkeeperId, archivedAt: null },
          { $set: summary },
          { new: true, runValidators: true, session },
        ).lean();
        if (!customer) return;
        const result = await Transaction.deleteOne({ _id: record._id, ownerId: shopkeeperId }, { session });
        if (result.deletedCount !== 1) {
          const error = new Error('The transaction changed while it was being deleted.');
          error.code = 'TRANSACTION_DELETE_CONFLICT';
          throw error;
        }
        deleted = true;
      });
      return deleted;
    } catch (error) {
      if (error.code === 'BALANCE_EXCEEDED') return { error: 'balance_exceeded' };
      if (error.code === 'TRANSACTION_DELETE_CONFLICT') return false;
      throw error;
    } finally {
      await session.endSession();
    }
  }

  const transaction = memory.transactions.get(transactionId);
  if (!transaction || transaction.shopkeeperId !== shopkeeperId) return false;
  const customer = await findCustomer(shopkeeperId, transaction.customerId);
  if (!customer) return false;
  const transactions = Array.from(memory.transactions.values())
    .filter((record) => record.id !== transactionId
      && record.shopkeeperId === shopkeeperId
      && record.customerId === customer.id);
  const summary = customerLedgerSummary(transactions);
  if (summary.balance < 0) return { error: 'balance_exceeded' };
  memory.transactions.delete(transactionId);
  memory.customers.set(customer.id, { ...customer, ...summary, updatedAt: new Date() });
  await persistLocalData();
  return true;
}

export async function createTransaction(shopkeeperId, customer, transaction) {
  if (isMongo()) {
    const session = await mongoose.startSession();
    let result;
    try {
      await session.withTransaction(async () => {
        const [record] = await Transaction.create([{
          ...transaction,
          ownerId: shopkeeperId,
          shopkeeperId,
          customerId: customer.id,
          description: transaction.voiceInput || '',
          confirmationStatus: 'confirmed',
        }], { session });
        const balanceChange = transaction.type === 'credit' ? transaction.amount : -transaction.amount;
        const update = transaction.type === 'credit'
          ? { $inc: { outstandingBalance: balanceChange, balance: balanceChange, totalCredit: transaction.amount }, $set: { dueDate: transaction.dueDate } }
          : { $inc: { outstandingBalance: balanceChange, balance: balanceChange, totalPaid: transaction.amount } };
        const balanceFilter = transaction.type === 'payment'
          ? { outstandingBalance: { $gte: transaction.amount } }
          : {};
        const updatedCustomer = await Customer.findOneAndUpdate(
          { _id: customer.id, ownerId: shopkeeperId, archivedAt: null, ...balanceFilter },
          { ...update, $set: { ...update.$set, lastTransactionAt: new Date() } },
          { new: true, session },
        ).lean();
        if (!updatedCustomer) {
          const error = new Error('Payment exceeds the outstanding balance.');
          error.code = 'BALANCE_EXCEEDED';
          throw error;
        }
        result = {
          transaction: { ...transactionPlain(record), customerName: customer.name },
          customer: customerPlain(updatedCustomer),
        };
      });
      return result;
    } catch (error) {
      if (error.code === 'BALANCE_EXCEEDED') return { error: 'balance_exceeded' };
      throw error;
    } finally {
      await session.endSession();
    }
  }

  if (transaction.type === 'payment' && transaction.amount > customer.balance) {
    return { error: 'balance_exceeded' };
  }
  const now = new Date();
  const updatedCustomer = {
    ...customer,
    balance: customer.balance + (transaction.type === 'credit' ? transaction.amount : -transaction.amount),
    totalCredit: customer.totalCredit + (transaction.type === 'credit' ? transaction.amount : 0),
    totalPaid: customer.totalPaid + (transaction.type === 'payment' ? transaction.amount : 0),
    dueDate: transaction.type === 'credit' ? transaction.dueDate : customer.dueDate,
    lastTransactionAt: now,
    updatedAt: now,
  };
  const record = {
    ...transaction,
    shopkeeperId,
    customerId: customer.id,
    confirmationStatus: 'confirmed',
    id: randomUUID(),
    createdAt: now,
  };
  memory.customers.set(customer.id, updatedCustomer);
  memory.transactions.set(record.id, record);
  await persistLocalData();
  return {
    transaction: { ...record, customerName: customer.name },
    customer: updatedCustomer,
  };
}
