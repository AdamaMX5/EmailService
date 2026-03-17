import mongoose from 'mongoose';

const emailSchema = new mongoose.Schema(
  {
    to: { type: String, required: true },
    cc: [String],
    bcc: [String],
    from: { type: String },
    replyTo: { type: String },
    subject: { type: String, required: true },
    body: { type: String, required: true },
    isHtml: { type: Boolean, default: false },
    type: {
      type: String,
      enum: ['single', 'newsletter'],
      default: 'single',
    },
    // 1 = high priority (single emails), 2 = low priority (newsletters)
    priority: { type: Number, default: 1 },
    status: {
      type: String,
      enum: ['pending', 'processing', 'sent', 'failed'],
      default: 'pending',
    },
    attempts: { type: Number, default: 0 },
    lastError: { type: String },
    sentAt: { type: Date },
    ignoreException: { type: Boolean, default: false },
    metadata: { type: mongoose.Schema.Types.Mixed },
  },
  { timestamps: true }
);

// Auto-set priority based on email type
emailSchema.pre('save', function (next) {
  this.priority = this.type === 'newsletter' ? 2 : 1;
  next();
});

const Email = mongoose.models.Email || mongoose.model('Email', emailSchema);
export default Email;
