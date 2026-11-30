import mongoose from 'mongoose';

const customerSchema = new mongoose.Schema({
  ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  shopkeeperId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  customerName: { type: String, required: true, trim: true, maxlength: 70 },
  name: { type: String, trim: true, maxlength: 70 },
  phoneNumber: { type: String, default: '', trim: true, maxlength: 20 },
  phone: { type: String, default: '', trim: true, maxlength: 20 },
  address: { type: String, trim: true, default: '', maxlength: 200 },
  outstandingBalance: { type: Number, min: 0, default: 0 },
  balance: { type: Number, min: 0, default: 0 },
  totalCredit: { type: Number, min: 0, default: 0 },
  totalPaid: { type: Number, min: 0, default: 0 },
  dueDate: { type: String, default: null },
  lastTransactionAt: { type: Date, default: null },
  archivedAt: { type: Date, default: null },
}, { timestamps: true });

customerSchema.index({ shopkeeperId: 1, name: 1 });
customerSchema.index({ shopkeeperId: 1, phone: 1 });
customerSchema.index({ ownerId: 1, customerName: 1 });
customerSchema.index({ ownerId: 1, phoneNumber: 1 });
customerSchema.index({ ownerId: 1, customerName: 'text' });

export default mongoose.models.Customer || mongoose.model('Customer', customerSchema);
