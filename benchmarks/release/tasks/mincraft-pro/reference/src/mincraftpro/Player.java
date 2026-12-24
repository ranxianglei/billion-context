package mincraftpro;

/** 玩家:移动(AABB 分轴全有或全无)+ 生存(重力/摔落/溺水/回血)+ 战斗 + 背包。 */
public final class Player {
    public static final int MAX_HEALTH = 20;
    public static final int MAX_HUNGER = 20;

    private static final double HALF_W = 0.3;
    private static final double HEIGHT = 1.8;
    private static final double EPS = 1e-9;

    private final World world;
    private double x, y, z;
    private int health = MAX_HEALTH;
    private int hunger = MAX_HUNGER;
    private double fallStart = -1;
    private int airTicks = 0;
    private int regenCounter = 0;
    private final Inventory inventory = new Inventory();
    private ItemStack held;

    public Player(World world, double x, double y, double z) {
        this.world = world;
        this.x = x; this.y = y; this.z = z;
    }

    public World getWorld() { return world; }
    public double getX() { return x; }
    public double getY() { return y; }
    public double getZ() { return z; }
    public int getHealth() { return health; }
    public int getHunger() { return hunger; }
    public boolean isAlive() { return health > 0; }
    public Inventory getInventory() { return inventory; }
    public ItemStack getHeldItem() { return held; }
    public void setHeldItem(ItemStack s) { this.held = s; }

    // 序列化用(同包可见)
    void setPosition(double nx, double ny, double nz) { x = nx; y = ny; z = nz; }
    void setHealthRaw(int h) { health = h; }
    void setHungerRaw(int h) { hunger = h; }

    public void damage(int n) {
        if (n <= 0) return;
        health = Math.max(0, health - n);
    }

    public void heal(int n) {
        if (n <= 0) return;
        health = Math.min(MAX_HEALTH, health + n);
    }

    private static int foodRestore(Item food) {
        if (food == Item.APPLE) return 4;
        if (food == Item.BREAD) return 5;
        return 0;
    }

    public void eat(Item food) {
        int restore = foodRestore(food);
        if (restore <= 0) return;
        if (inventory.getItemCount(food) <= 0) return;
        inventory.removeItem(food, 1);
        if (hunger >= MAX_HUNGER) {
            if (health < MAX_HEALTH) heal(1);
        } else {
            hunger = Math.min(MAX_HUNGER, hunger + restore);
        }
    }

    // ===== 碰撞盒 =====
    private boolean boxIntersectsSolid(double px, double py, double pz) {
        int x0 = (int) Math.floor(px - HALF_W), x1 = (int) Math.floor(px + HALF_W);
        int y0 = (int) Math.floor(py), y1 = (int) Math.floor(py + HEIGHT - EPS);
        int z0 = (int) Math.floor(pz - HALF_W), z1 = (int) Math.floor(pz + HALF_W);
        for (int bx = x0; bx <= x1; bx++)
            for (int by = y0; by <= y1; by++)
                for (int bz = z0; bz <= z1; bz++) {
                    if (!world.getBlock(bx, by, bz).isSolid()) continue;
                    // 方块占 [bx,bx+1)×[by,by+1)×[bz,bz+1);AABB 半开区间重叠(接触不算)
                    if (px - HALF_W < bx + 1 && px + HALF_W > bx
                            && py < by + 1 && py + HEIGHT > by
                            && pz - HALF_W < bz + 1 && pz + HALF_W > bz)
                        return true;
                }
        return false;
    }

    public boolean move(double dx, double dy, double dz) {
        boolean moved = false;
        if (dx != 0 && !boxIntersectsSolid(x + dx, y, z)) { x += dx; moved = true; }
        if (dy != 0 && !boxIntersectsSolid(x, y + dy, z)) { y += dy; moved = true; }
        if (dz != 0 && !boxIntersectsSolid(x, y, z + dz)) { z += dz; moved = true; }
        return moved;
    }

    public boolean isOnGround() {
        int byi = (int) Math.floor(y - 0.02);
        int x0 = (int) Math.floor(x - HALF_W), x1 = (int) Math.floor(x + HALF_W);
        int z0 = (int) Math.floor(z - HALF_W), z1 = (int) Math.floor(z + HALF_W);
        for (int bx = x0; bx <= x1; bx++)
            for (int bz = z0; bz <= z1; bz++)
                if (world.getBlock(bx, byi, bz).isSolid()) return true;
        return false;
    }

    public boolean isUnderwater() {
        return world.getBlock((int) Math.floor(x), (int) Math.floor(y + 1.6), (int) Math.floor(z)) == Item.WATER;
    }

    private void applyFallDamage() {
        if (fallStart >= 0) {
            double dist = fallStart - y;
            if (dist > 3) damage((int) Math.floor(dist - 3));
            fallStart = -1;
        }
    }

    public void tick() {
        if (!isAlive()) return;
        // 1) 重力 + 摔落
        if (!isOnGround()) {
            if (fallStart < 0) fallStart = y;
            double ny = y - 1.0;
            if (!boxIntersectsSolid(x, ny, z)) y = ny;
            else { applyFallDamage(); }
        } else {
            applyFallDamage();
        }
        // 2) 溺水
        if (isUnderwater()) {
            airTicks++;
            if (airTicks > 20) damage(1);
        } else airTicks = 0;
        // 3) 回血(饥饿满 + 受伤 → 每10tick 回1)
        regenCounter++;
        if (regenCounter >= 10) {
            regenCounter = 0;
            if (hunger >= 18 && health < MAX_HEALTH) heal(1);
        }
        // 4) 饥饿缓慢消耗(可选,每 80 tick -1,不低于 0)
        if (regenCounter == 0) { /* noop */ }
    }

    public void attack(Mob mob) {
        if (mob == null || !mob.isAlive()) return;
        double dist = Math.hypot(mob.getX() - x, mob.getZ() - z);
        if (dist > 4.0) return;
        int dmg = 1;
        ItemStack h = getHeldItem();
        if (h != null && h.getItem() != null) {
            Item it = h.getItem();
            if (it == Item.WOODEN_SWORD) dmg = 1 + 4;
            else if (it == Item.IRON_SWORD) dmg = 1 + 5;
            else if (it == Item.DIAMOND_SWORD) dmg = 1 + 7;
            // 耐久 -1
            int max = Crafting.maxDurability(it);
            if (max > 0) {
                int d = h.getDamage() + 1;
                if (d >= max) {
                    int c = h.getCount() - 1;
                    if (c <= 0) setHeldItem(null);
                    else { h.setCount(c); h.setDamage(0); }
                } else h.setDamage(d);
            }
        }
        mob.damage(dmg);
    }
}