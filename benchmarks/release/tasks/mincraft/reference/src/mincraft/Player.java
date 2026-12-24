package mincraft;

/**
 * 玩家:(x,y,z)=碰撞盒底面中心(脚底)。碰撞盒 = [x-0.4,x+0.4]×[y,y+1.8]×[z-0.4,z+0.4]。
 * move 分轴"全有或全无":某轴移动会导致碰撞盒与固体相交→该轴位移置 0(不部分滑动),其余轴照常。
 * tick:脚下无固体支撑则下落一格(y-=1)。
 */
public final class Player {
    private static final double HALF_W = 0.4; // X/Z 半宽
    private static final double HEIGHT = 1.8; // Y 高
    private static final double EPS = 1e-9;

    private final World world;
    private double x, y, z;
    private Inventory inventory; // 懒创建

    public Player(World world, double x, double y, double z) {
        if (world == null) throw new IllegalArgumentException("world null");
        this.world = world; this.x = x; this.y = y; this.z = z;
    }

    public double getX() { return x; }
    public double getY() { return y; }
    public double getZ() { return z; }

    public Inventory getInventory() {
        if (inventory == null) inventory = new Inventory();
        return inventory;
    }

    /** 重力:脚下(碰撞盒下移微量后)无固体支撑 → 下落一格。 */
    public void tick() {
        if (!boxIntersectsSolid(x, y - 0.05, z)) {
            y -= 1.0;
        }
    }

    /** 分轴移动,全有或全无;真正发生位移返回 true。 */
    public boolean move(double dx, double dy, double dz) {
        boolean moved = false;
        if (dx != 0) {
            double nx = x + dx;
            if (!boxIntersectsSolid(nx, y, z)) { x = nx; moved = true; }
        }
        if (dy != 0) {
            double ny = y + dy;
            if (!boxIntersectsSolid(x, ny, z)) { y = ny; moved = true; }
        }
        if (dz != 0) {
            double nz = z + dz;
            if (!boxIntersectsSolid(x, y, nz)) { z = nz; moved = true; }
        }
        return moved;
    }

    /** 位置 (nx,ny,nz) 处的玩家碰撞盒是否与任一固体方块精确相交。 */
    private boolean boxIntersectsSolid(double nx, double ny, double nz) {
        int x0 = (int) Math.floor(nx - HALF_W), x1 = (int) Math.floor(nx + HALF_W);
        int y0 = (int) Math.floor(ny), y1 = (int) Math.floor(ny + HEIGHT - EPS);
        int z0 = (int) Math.floor(nz - HALF_W), z1 = (int) Math.floor(nz + HALF_W);
        for (int bx = x0; bx <= x1; bx++)
            for (int by = y0; by <= y1; by++)
                for (int bz = z0; bz <= z1; bz++)
                    if (world.getBlock(bx, by, bz).isSolid()) {
                        // 精确 AABB 重叠(半开区间,接触不算重叠)
                        if (nx + HALF_W > bx && nx - HALF_W < bx + 1
                                && ny + HEIGHT > by && ny < by + 1
                                && nz + HALF_W > bz && nz - HALF_W < bz + 1)
                            return true;
                    }
        return false;
    }
}