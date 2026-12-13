package mincraftpro;

/** 生物:敌对(追击/攻击/苦力怕自爆)、被动(确定性游走)、重力、死亡掉落。 */
public final class Mob {
    private static final double HALF_W = 0.3;
    private static final double HEIGHT = 1.8;
    private static final double EPS = 1e-9;

    private final MobType type;
    private final World world;
    private double x, y, z;
    private int health;
    private boolean alive = true;
    private long tickCount = 0;

    public Mob(MobType type, World world, double x, double y, double z) {
        this.type = type;
        this.world = world;
        this.x = x; this.y = y; this.z = z;
        this.health = type.maxHealth();
    }

    public MobType getType() { return type; }
    public World getWorld() { return world; }
    public double getX() { return x; }
    public double getY() { return y; }
    public double getZ() { return z; }
    public int getHealth() { return health; }
    public boolean isAlive() { return alive && health > 0; }
    public boolean isHostile() { return type.isHostile(); }

    private boolean boxIntersectsSolid(double px, double py, double pz) {
        int x0 = (int) Math.floor(px - HALF_W), x1 = (int) Math.floor(px + HALF_W);
        int y0 = (int) Math.floor(py), y1 = (int) Math.floor(py + HEIGHT - EPS);
        int z0 = (int) Math.floor(pz - HALF_W), z1 = (int) Math.floor(pz + HALF_W);
        for (int bx = x0; bx <= x1; bx++)
            for (int by = y0; by <= y1; by++)
                for (int bz = z0; bz <= z1; bz++) {
                    if (!world.getBlock(bx, by, bz).isSolid()) continue;
                    if (px - HALF_W < bx + 1 && px + HALF_W > bx
                            && py < by + 1 && py + HEIGHT > by
                            && pz - HALF_W < bz + 1 && pz + HALF_W > bz)
                        return true;
                }
        return false;
    }

    private boolean onGround() {
        int byi = (int) Math.floor(y - 0.02);
        int x0 = (int) Math.floor(x - HALF_W), x1 = (int) Math.floor(x + HALF_W);
        int z0 = (int) Math.floor(z - HALF_W), z1 = (int) Math.floor(z + HALF_W);
        for (int bx = x0; bx <= x1; bx++)
            for (int bz = z0; bz <= z1; bz++)
                if (world.getBlock(bx, byi, bz).isSolid()) return true;
        return false;
    }

    private void moveMob(double dx, double dy, double dz) {
        if (dx != 0 && !boxIntersectsSolid(x + dx, y, z)) x += dx;
        if (dy != 0 && !boxIntersectsSolid(x, y + dy, z)) y += dy;
        if (dz != 0 && !boxIntersectsSolid(x, y, z + dz)) z += dz;
    }

    public void tick(Player p) {
        if (!isAlive()) return;
        tickCount++;
        // 重力
        if (!onGround()) {
            double ny = y - 1.0;
            if (!boxIntersectsSolid(x, ny, z)) y = ny;
        }
        if (type.isHostile() && p != null && p.isAlive()) {
            double dx = p.getX() - x, dz = p.getZ() - z;
            double dist = Math.hypot(dx, dz);
            if (type == MobType.CREEPER) {
                if (dist <= 1.5) { explode(); alive = false; return; }
            }
            if (dist <= 16.0 && dist > 0.0001) {
                double speed = type.moveSpeed();
                moveMob(dx / dist * speed, 0, dz / dist * speed);
                if (dist <= 1.5 && type != MobType.CREEPER) p.damage(type.attackDamage());
            }
        } else {
            // 被动:确定性游走(依赖 tickCount + 类型 + 位置哈希)
            double speed = type.moveSpeed();
            long h = Noise.hash(type.ordinal() * 31L + 7, tickCount, (long) (x * 7919 + z * 104729));
            double angle = ((h >>> 11) * (1.0 / 9007199254740992.0)) * 2.0 * Math.PI;
            moveMob(Math.cos(angle) * speed, 0, Math.sin(angle) * speed);
        }
    }

    private void explode() {
        int cx = (int) Math.floor(x), cy = (int) Math.floor(y), cz = (int) Math.floor(z);
        for (int dx = -3; dx <= 3; dx++)
            for (int dy = -3; dy <= 3; dy++)
                for (int dz = -3; dz <= 3; dz++) {
                    int bx = cx + dx, by = cy + dy, bz = cz + dz;
                    Item b = world.getBlock(bx, by, bz);
                    if (b != Item.AIR && b != Item.BEDROCK) world.setBlock(bx, by, bz, Item.AIR);
                }
    }

    public void damage(int n) {
        if (n <= 0 || !isAlive()) return;
        health -= n;
        if (health <= 0) {
            health = 0;
            alive = false;
            world.addDrop(type.drop()); // 死亡掉落
        }
    }
}