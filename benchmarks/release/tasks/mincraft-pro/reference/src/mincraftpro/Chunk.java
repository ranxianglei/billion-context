package mincraftpro;

/** 16×16×16 区块。局部坐标 0..15。 */
public final class Chunk {
    public static final int SIZE = 16;

    private final int chunkX;
    private final int chunkZ;
    private final int height;
    private final Item[] blocks; // 索引 = (y*SIZE + z)*SIZE + x  (x 主序,确定性)

    public Chunk(int chunkX, int chunkZ, int height) {
        this.chunkX = chunkX;
        this.chunkZ = chunkZ;
        this.height = height;
        this.blocks = new Item[SIZE * SIZE * height];
        java.util.Arrays.fill(this.blocks, Item.AIR);
    }

    private int idx(int x, int y, int z) { return (y * SIZE + z) * SIZE + x; }

    public Item get(int x, int y, int z) {
        if (x < 0 || x >= SIZE || y < 0 || y >= height || z < 0 || z >= SIZE) return Item.AIR;
        return blocks[idx(x, y, z)];
    }

    public void set(int x, int y, int z, Item b) {
        if (x < 0 || x >= SIZE || y < 0 || y >= height || z < 0 || z >= SIZE) return;
        blocks[idx(x, y, z)] = (b == null ? Item.AIR : b);
    }

    public int chunkX() { return chunkX; }
    public int chunkZ() { return chunkZ; }
    public int height() { return height; }
}