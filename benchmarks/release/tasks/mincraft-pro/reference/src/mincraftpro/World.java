package mincraftpro;

import java.util.ArrayList;
import java.util.List;

/**
 * 世界:区块存储 + 确定性地形生成 + 挖掘/重力/流体 + 生物 + 昼夜 + 光照图。
 * 确定性铁律:generate/tick 全部是 seed 与状态的纯函数,禁 random/nanoTime/无序遍历。
 */
public final class World {
    public static final int DEFAULT_CHUNKS = 4;      // 4×4 区块 = 64×64
    public static final int HEIGHT = 64;
    public static final int SEA_LEVEL = 32;

    private final long seed;
    private final int chunksX, chunksZ;
    private final int width, depth, height;
    private final Chunk[] chunks;

    private final List<Item> drops = new ArrayList<>();   // 地面掉落队列(挖掘/生物共用)
    private final List<Mob> mobs = new ArrayList<>();
    private int[] lightMap;                                 // LightEngine 填充
    private long time = 0;                                  // 0..24000

    public World(long seed) { this(seed, DEFAULT_CHUNKS, DEFAULT_CHUNKS); }

    public World(long seed, int chunksX, int chunksZ) {
        this.seed = seed;
        this.chunksX = Math.max(1, chunksX);
        this.chunksZ = Math.max(1, chunksZ);
        this.width = this.chunksX * Chunk.SIZE;
        this.depth = this.chunksZ * Chunk.SIZE;
        this.height = HEIGHT;
        this.chunks = new Chunk[this.chunksX * this.chunksZ];
        for (int i = 0; i < chunks.length; i++)
            chunks[i] = new Chunk(i % this.chunksX, i / this.chunksX, height);
    }

    public long seed() { return seed; }
    public int widthInBlocks() { return width; }
    public int depthInBlocks() { return depth; }
    public int heightInBlocks() { return height; }
    public int height() { return height; }
    public int chunksX() { return chunksX; }
    public int chunksZ() { return chunksZ; }

    // ===== 方块访问 =====
    public Item getBlock(int x, int y, int z) {
        if (x < 0 || x >= width || y < 0 || y >= height || z < 0 || z >= depth) return Item.AIR;
        Chunk c = chunks[(z >> 4) * chunksX + (x >> 4)];
        return c.get(x & 15, y, z & 15);
    }

    public void setBlock(int x, int y, int z, Item b) {
        if (x < 0 || x >= width || y < 0 || y >= height || z < 0 || z >= depth) return;
        Chunk c = chunks[(z >> 4) * chunksX + (x >> 4)];
        c.set(x & 15, y, z & 15, b == null ? Item.AIR : b);
    }

    public boolean isChunkLoaded(int cx, int cz) {
        return cx >= 0 && cx < chunksX && cz >= 0 && cz < chunksZ;
    }

    public Chunk getChunk(int cx, int cz) {
        if (!isChunkLoaded(cx, cz)) return null;
        return chunks[cz * chunksX + cx];
    }

    // ===== 群系 =====
    public Biome biomeAt(int x, int z) {
        double temp = Noise.valueNoise(seed + 11, x, z, 40);
        double humid = Noise.valueNoise(seed + 77, x, z, 40);
        if (temp < 0.32) return Biome.SNOWY;
        if (temp > 0.68 && humid < 0.42) return Biome.DESERT;
        if (humid > 0.62) return Biome.FOREST;
        if (humid < 0.30) return temp > 0.5 ? Biome.DESERT : Biome.PLAINS;
        return Biome.PLAINS;
    }

    private int surfaceHeight(int x, int z) {
        double base = Noise.valueNoise(seed, x, z, 32);       // 大尺度
        double detail = Noise.valueNoise(seed + 50, x, z, 9); // 小尺度
        int h = (int) Math.round(SEA_LEVEL - 8 + base * 22 + detail * 5);
        if (h < 2) h = 2;
        if (h > height - 10) h = height - 10;
        return h;
    }

    // ===== 地形生成(确定性)=====
    public void generate() {
        // 1) 地层 + 水
        for (int x = 0; x < width; x++) {
            for (int z = 0; z < depth; z++) {
                int surf = surfaceHeight(x, z);
                Biome bio = biomeAt(x, z);
                for (int y = 0; y < height; y++) {
                    Item b;
                    if (y == 0) b = Item.BEDROCK;
                    else if (y < surf - 2) b = Item.STONE;
                    else if (y < surf) b = (bio == Biome.DESERT || bio == Biome.BEACH) ? Item.SAND : Item.DIRT;
                    else if (y == surf) b = surfaceBlock(bio);
                    else if (y <= SEA_LEVEL) b = Item.WATER;
                    else b = Item.AIR;
                    setBlock(x, y, z, b);
                }
            }
        }
        // 2) 洞穴(3D 噪声,只雕地下固体,不雕基岩)
        for (int x = 1; x < width - 1; x++)
            for (int z = 1; z < depth - 1; z++)
                for (int y = 1; y < height - 4; y++) {
                    Item b = getBlock(x, y, z);
                    if (b == Item.STONE || b == Item.DIRT) {
                        long h = Noise.hash3(seed + 303, x, y, z);
                        double cave = (h >>> 11) * (1.0 / 9007199254740992.0);
                        if (cave < 0.42) setBlock(x, y, z, Item.AIR);
                    }
                }
        // 3) 矿石(只在剩余 STONE 中,钻石仅 y<=16)
        for (int x = 0; x < width; x++)
            for (int z = 0; z < depth; z++)
                for (int y = 1; y < height; y++) {
                    if (getBlock(x, y, z) != Item.STONE) continue;
                    long h = Noise.hash3(seed + 404, x, y, z);
                    int bucket = (int) ((h >>> 7) % 1000);
                    if (y <= 16 && bucket < 3) setBlock(x, y, z, Item.DIAMOND_ORE);       // 钻石稀有
                    else if (y >= 4 && y <= 56 && bucket < 12) setBlock(x, y, z, Item.IRON_ORE);
                    else if (y >= 8 && y <= 60 && bucket < 28) setBlock(x, y, z, Item.COAL_ORE);
                }
        // 4) 树(PLAINS/FOREST 的 GRASS 地表,确定性间距)
        for (int x = 3; x < width - 3; x++)
            for (int z = 3; z < depth - 3; z++) {
                Biome bio = biomeAt(x, z);
                if (bio != Biome.PLAINS && bio != Biome.FOREST) continue;
                int surf = surfaceHeight(x, z);
                if (surf + 1 >= SEA_LEVEL) continue;            // 不长水里
                if (getBlock(x, surf, z) != Item.GRASS) continue;
                long h = Noise.hash(seed + 999, x, z);
                if ((h >>> 3) % 11 != 0) continue;               // 间距
                plantTree(x, surf + 1, z, (int) ((h >>> 20) % 3));
            }
    }

    private Item surfaceBlock(Biome bio) {
        switch (bio) {
            case DESERT: case BEACH: case OCEAN: return Item.SAND;
            case MOUNTAINS: return Item.STONE;
            case SNOWY: return Item.SNOW;
            default: return Item.GRASS; // PLAINS / FOREST
        }
    }

    private void plantTree(int x, int yBase, int z, int extra) {
        int trunkH = 4 + extra;
        if (yBase + trunkH + 2 >= height) return;
        for (int i = 0; i < trunkH; i++) setBlock(x, yBase + i, z, Item.OAK_LOG);
        int top = yBase + trunkH - 1;
        for (int dy = -1; dy <= 1; dy++)
            for (int dx = -2; dx <= 2; dx++)
                for (int dz = -2; dz <= 2; dz++) {
                    int lx = x + dx, ly = top + dy, lz = z + dz;
                    if (ly >= height || ly < 0) continue;
                    if (Math.abs(dx) == 2 && Math.abs(dz) == 2) continue; // 切角
                    if (getBlock(lx, ly, lz) == Item.AIR) setBlock(lx, ly, lz, Item.OAK_LEAVES);
                }
        // 顶冠
        for (int dx = -1; dx <= 1; dx++)
            for (int dz = -1; dz <= 1; dz++) {
                int lx = x + dx, ly = top + 1, lz = z + dz;
                if (ly < height && getBlock(lx, ly, lz) == Item.AIR) setBlock(lx, ly, lz, Item.OAK_LEAVES);
            }
        setBlock(x, top, z, Item.OAK_LOG);
    }

    // ===== 挖掘 =====
    public boolean mine(int x, int y, int z, Item tool) {
        Item b = getBlock(x, y, z);
        if (b == Item.AIR) return false;
        if (b.hardness() < 0) return false; // 基岩
        ToolType req = b.requiredTool();
        boolean canMine;
        if (req == ToolType.NONE) canMine = true; // 空手可挖
        else canMine = (tool != null && tool.isTool() && tool.requiredTool() == req);
        if (!canMine) return false;
        setBlock(x, y, z, Item.AIR);
        Item drop = b.dropAs();
        if (drop != null) drops.add(drop);
        return true;
    }

    public int dropCount() { return drops.size(); }

    public Item popDrop() {
        return drops.isEmpty() ? null : drops.remove(0);
    }

    public void addDrop(Item item) { if (item != null) drops.add(item); }

    // ===== 重力(每 tick 每块至多下落一格;自底向上扫描防连锁)=====
    public void tickGravity() {
        for (int y = 1; y < height; y++)
            for (int x = 0; x < width; x++)
                for (int z = 0; z < depth; z++) {
                    Item b = getBlock(x, y, z);
                    if (b == null || !b.hasGravity()) continue;
                    Item below = getBlock(x, y - 1, z);
                    if (!below.isSolid()) { // 下方非固体(空气/液体)→ 下落
                        setBlock(x, y, z, Item.AIR);
                        setBlock(x, y - 1, z, b);
                    }
                }
    }

    // ===== 流体(确定性:y 降 → x 升 → z 升)=====
    public void tickFluids() {
        // 1) 水 + 岩浆 → 石头
        for (int y = height - 1; y >= 0; y--)
            for (int x = 0; x < width; x++)
                for (int z = 0; z < depth; z++) {
                    if (getBlock(x, y, z) != Item.LAVA) continue;
                    for (int[] d : SIX) {
                        int nx = x + d[0], ny = y + d[1], nz = z + d[2];
                        if (getBlock(nx, ny, nz) == Item.WATER) {
                            setBlock(x, y, z, Item.STONE);
                            setBlock(nx, ny, nz, Item.STONE);
                            break;
                        }
                    }
                }
        // 2) 水源向水平相邻空气扩一格(先收集再应用,防单 tick  runaway)
        List<int[]> toWet = new ArrayList<>();
        for (int y = height - 1; y >= 0; y--)
            for (int x = 0; x < width; x++)
                for (int z = 0; z < depth; z++) {
                    if (getBlock(x, y, z) != Item.WATER) continue;
                    for (int[] d : HORIZONTAL) {
                        int nx = x + d[0], ny = y + d[1], nz = z + d[2];
                        if (getBlock(nx, ny, nz) == Item.AIR) toWet.add(new int[]{nx, ny, nz});
                    }
                }
        for (int[] p : toWet) setBlock(p[0], p[1], p[2], Item.WATER);
    }

    private static final int[][] SIX = {{1,0,0},{-1,0,0},{0,1,0},{0,-1,0},{0,0,1},{0,0,-1}};
    private static final int[][] HORIZONTAL = {{1,0,0},{-1,0,0},{0,0,1},{0,0,-1}};

    // ===== 生物 =====
    public List<Mob> getMobs() { return mobs; }
    public void addMob(Mob m) { if (m != null) mobs.add(m); }

    public void tickMobs(Player p) {
        for (Mob m : new ArrayList<>(mobs)) if (m.isAlive()) m.tick(p);
    }

    public void tickSpawns(Player p) {
        // 白天生成被动生物(牛/猪)于草/土地表;确定性
        if (p == null) return;
        int px = (int) Math.floor(p.getX()), pz = (int) Math.floor(p.getZ());
        int spawned = 0;
        for (int r = 4; r <= 12 && spawned < 3; r += 4) {
            for (int dx = -r; dx <= r && spawned < 3; dx += 2)
                for (int dz = -r; dz <= r && spawned < 3; dz += 2) {
                    int x = px + dx, z = pz + dz;
                    if (x < 1 || x >= width - 1 || z < 1 || z >= depth - 1) continue;
                    for (int y = height - 2; y >= 1; y--) {
                        Item below = getBlock(x, y - 1, z);
                        if (below.isSolid()) { // 任意固体地表皆可生成(草/土/沙/石……),稳健不依赖群系
                            if (getBlock(x, y, z) == Item.AIR && getBlock(x, y + 1, z) == Item.AIR) {
                                MobType t = ((Noise.hash(seed + 555, x, z) >>> 1) & 1) == 0 ? MobType.COW : MobType.PIG;
                                addMob(new Mob(t, this, x + 0.5, y, z + 0.5));
                                spawned++;
                            }
                            break;
                        }
                    }
                }
        }
    }

    // ===== 昼夜 =====
    public long getTime() { return time; }
    public void setTime(long t) { this.time = ((t % 24000) + 24000) % 24000; }
    public void tickTime() { this.time = (this.time + 1) % 24000; }
    public boolean isNight() { return time >= 13000 && time < 23000; }
    public boolean isDay() { return !isNight(); }

    // ===== 光照图(LightEngine 用)=====
    int[] lightMap() { return lightMap; }
    void setLightMap(int[] m) { this.lightMap = m; }
}