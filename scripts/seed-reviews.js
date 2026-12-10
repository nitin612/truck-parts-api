const mongoose = require('mongoose');
const dotenv = require('dotenv');
const path = require('path');

dotenv.config({ path: path.join(__dirname, '../.env') });

const Review = require('../src/models/Review');
const User = require('../src/models/User');

const TESTIMONIALS_DATA = [
  {
    reviewerName: 'Rudi Santoso',
    reviewerRole: 'Fleet Manager, Melbourne Transport',
    comment: 'Aurex matched our body hardware in one call and had it on the dock next morning. Zero downtime on our linehaul fleet.',
    rating: 5,
    truckModelReviewed: 'Kenworth T909 Linehaul Fleet',
    isFeaturedTestimonial: true,
    isApproved: true
  },
  {
    reviewerName: 'Sneha Kulkarni',
    reviewerRole: 'Production Lead, Cutwell Bodies',
    comment: 'Door locking gear and keeper sets match our CAD specs flawlessly. No guessing left or right configurations.',
    rating: 5,
    truckModelReviewed: 'Custom Rigid Bodies',
    isFeaturedTestimonial: true,
    isApproved: true
  },
  {
    reviewerName: 'Vikram Nair',
    reviewerRole: 'Maintenance Lead, AusTrans Logistics',
    comment: '30-day billing, bulk fleet rates, and ADR compliance certificates provided on every consignment without asking.',
    rating: 5,
    truckModelReviewed: 'B-Double Linehaul Combinations',
    isFeaturedTestimonial: true,
    isApproved: true
  },
  {
    reviewerName: 'Maria Anggraini',
    reviewerRole: 'Workshop Owner, Geelong Heavy Repairs',
    comment: 'Direct fit replacement powerpacks and hydraulic cylinders arrived within 24 hours. Saved our breakdown crew a full day.',
    rating: 5,
    truckModelReviewed: 'Cantilever Tail Lift Fleet',
    isFeaturedTestimonial: true,
    isApproved: true
  },
  {
    reviewerName: 'Aarav Sharma',
    reviewerRole: 'Quality Head, Aeroworks Transport',
    comment: 'Toolbox latches, locks, and cam seals all in one invoice. Ordered Friday, fitted and certified Monday morning.',
    rating: 5,
    truckModelReviewed: 'Volvo FH16 & Mack Super-Liner',
    isFeaturedTestimonial: true,
    isApproved: true
  }
];

async function seed() {
  try {
    await mongoose.connect(process.env.MONGO_URI);
    console.log('Connected to MongoDB');

    // 1. Seed Featured Testimonials
    console.log('Seeding homepage testimonials...');
    // Remove previous testimonials to avoid duplication
    await Review.deleteMany({ isFeaturedTestimonial: true });
    for (const item of TESTIMONIALS_DATA) {
      await Review.create(item);
    }
    console.log(`Seeded ${TESTIMONIALS_DATA.length} homepage testimonials.`);

    // Product reviews are never seeded: product stars must come from real customer reviews only.

    console.log('Seed completed successfully!');
    process.exit(0);
  } catch (err) {
    console.error('Seed error:', err);
    process.exit(1);
  }
}

seed();
