import mongoose from 'mongoose';

const userSchema = new mongoose.Schema({
  name: { type: String, trim: true, default: '', maxlength: 70 },
  phoneNumber: { type: String, required: true, unique: true, trim: true, maxlength: 20 },
  shopName: { type: String, trim: true, default: '', maxlength: 100 },
  preferredLanguage: { type: String, enum: ['en', 'te', 'hi'], default: 'en' },
}, { timestamps: true });

export default mongoose.models.User || mongoose.model('User', userSchema);
