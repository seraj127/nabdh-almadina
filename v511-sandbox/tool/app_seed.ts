// ============================================================
// v511-sandbox/tool/app_seed.ts
// زرع بيانات تحقق حية للاختبار الذهبي (Refund + Reconciliation)
// - مستخدم إداري + عميل + منتج + طلب محفظة مسلّم مدفوع كامل
// - يعمل على قاعدة التطبيق (SQLite) عبر Prisma المولّد
// سقالة تحقق معلنة — ليست من مخرجات v5.11
// ============================================================
import { PrismaClient } from '../../src/generated/sqlite';
import bcrypt from 'bcryptjs';

const db = new PrismaClient({
  datasourceUrl: 'file:/home/z/my-project/db/custom.db',
});

async function main() {
  const existingAdmin = await db.user.findFirst({ where: { phone: '0910000001' } });
  if (existingAdmin) {
    console.log('SEED_SKIPPED: already seeded');
    return;
  }

  const admin = await db.user.create({
    data: {
      phone: '0910000001',
      name: 'مدير التحقق',
      passwordHash: await bcrypt.hash('Admin@123', 10),
      role: 'admin',
    },
  });

  const customer = await db.user.create({
    data: {
      phone: '0912000002',
      name: 'عميل التحقق',
      walletBalance: 0,
    },
  });

  const category = await db.category.create({
    data: { nameAr: 'فئة التحقق', nameEn: 'Verify Category', slug: 'verify-cat', isActive: true },
  });

  const product = await db.product.create({
    data: {
      categoryId: category.id,
      nameAr: 'منتج التحقق',
      nameEn: 'Verify Product',
      sku: 'VFY-001',
      price: 100,
      images: '[]',
      stock: 50,
      isActive: true,
    },
  });

  const order = await db.order.create({
    data: {
      userId: customer.id,
      orderNumber: 'ORD-VFY-001',
      status: 'delivered',
      paymentMethod: 'wallet',
      paymentStatus: 'paid',
      subtotal: 100,
      deliveryFee: 0,
      total: 100,
      currency: 'LYD',
      deliveredAt: new Date(),
      items: {
        create: [{
          productId: product.id,
          nameAr: 'منتج التحقق',
          nameEn: 'Verify Product',
          price: 100,
          quantity: 1,
          total: 100,
        }],
      },
    },
  });

  await db.paymentTransaction.create({
    data: {
      orderId: order.id,
      userId: customer.id,
      amount: 100,
      currency: 'LYD',
      method: 'wallet',
      status: 'completed',
      gatewayName: 'wallet',
      paidAt: new Date(),
    },
  });

  console.log(
    JSON.stringify({ adminId: admin.id, customerId: customer.id, orderId: order.id })
  );
}

main()
  .then(() => db.$disconnect())
  .catch(async (e) => {
    console.error(e);
    await db.$disconnect();
    process.exit(1);
  });
