package mincraft;

/**
 * 体素世界:三维方块网格 + 确定性地形生成 + 重力 tick。
 * 坐标:x∈[0,w), y∈[0,h)(y 向上增大,顶为空底为基岩), z∈[0,d)。
 * 方块 (bx,by,bz) 占单位立方 [bx,bx+1)×[by,by+1)×[bz,bz+1)。
 */
public final class World {
    public static final int DEFAULT_W = 16, DEFAULT_H = 16, DEFAULT_D = 16;

    private final long seed;
    private final int w, h, d;
    private final BlockType[][][] blocks; // [x][y][z]

    public World(long seed) { this(seed, DEFAULT_W, DEFAULT_H, DEFAULT_D); }

    public World(long seed, int w, int h, int d) {
        if (w <= 0 || h <= 0 || d <= 0) throw new IllegalArgumentException("dims must be > 0");
        this.seed = seed;
        this.w = w; this.h = h; this.d = d;
        this.blocks = new BlockType[w][h][d];
        for (int x = 0; x < w; x++)
            for (int y = 0; y < h; y++)
                for (int z = 0; z < d; z++)
                    blocks[x][y][z] = BlockType.AIR;
    }

    public int width() { return w; }
    public int height() { return h; }
    public int depth() { return d; }
    public long seed() { return seed; }

    public BlockType getBlock(int x, int y, int z) {
        if (x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d) return BlockType.AIR;
        return blocks[x][y][z];
    }

    public void setBlock(int x, int y, int z, BlockType t) {
        if (x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d) return; // 越界忽略
        blocks[x][y][z] = (t == null) ? BlockType.AIR : t;
    }

    /** 由 seed 确定性生成地形(同 seed 必同世界)。 */
    public void generate() {
        final int WATER_LEVEL = 5;
        for (int x = 0; x < w; x++) {
            for (int z = 0; z < d; z++) {
                int ground = 3 + (hash(seed, x, 7, z) % 7); // 3..9 固体层数
                for (int y = 0; y < h; y++) {
                    BlockType t;
                    if (y == 0) t = BlockType.BEDROCK;
                    else if (y < ground - 2) t = BlockType.STONE;
                    else if (y < ground) t = BlockType.DIRT;
                    else if (y == ground) t = (ground < WATER_LEVEL) ? BlockType.SAND : BlockType.GRASS;
                    else if (y < WATER_LEVEL) t = BlockType.WATER; // 地面低于水位 → 注水成湖
                    else t = BlockType.AIR;
                    blocks[x][y][z] = t;
                }
            }
        }
    }

    /** 推进一个 tick:重力。每个 SAND 若下方紧邻非固体则下落恰好一格(自底向上处理,堆叠随落不连锁超一格)。 */
    public void tick() {
        for (int y = 0; y < h; y++) {
            for (int x = 0; x < w; x++) {
                for (int z = 0; z < d; z++) {
                    if (blocks[x][y][z] == BlockType.SAND && y > 0 && !blocks[x][y - 1][z].isSolid()) {
                        blocks[x][y - 1][z] = BlockType.SAND;
                        blocks[x][y][z] = BlockType.AIR;
                    }
                }
            }
        }
    }

    /** splitmix64 风格混合器:确定性 + 良好雪崩效应。 */
    private static int hash(long seed, int x, int y, int z) {
        long hh = seed * 0x9E3779B97F4A7C15L;
        hh ^= (x + 0x9E3779B9L) * 0x85EBCA77L;
        hh ^= (y + 0xC2B2AE3DL) * 0xFF51AFD7L;
        hh ^= (z + 0x27D4EB2FL) * 0x165667B1L;
        hh ^= (hh >>> 33);
        hh *= 0xFF51AFD7ED558CCDL;
        hh ^= (hh >>> 33);
        return (int) (hh & 0x7FFFFFFFL);
    }
}