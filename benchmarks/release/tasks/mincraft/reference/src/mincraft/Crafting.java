package mincraft;

/** 3×3 合成。契约配方:1 WOOD(任意格)→PLANKS;SAND 填满某 2×2(任意位置)→GLASS;其它→null。 */
public final class Crafting {

    public static BlockType craft(BlockType[][] grid) {
        if (grid == null || grid.length != 3) return null;
        for (BlockType[] row : grid) if (row == null || row.length != 3) return null;

        // 配方优先级:先判更具体的 2×2 SAND→GLASS,再判 WOOD→PLANKS。
        if (hasFull2x2Of(grid, BlockType.SAND)) return BlockType.GLASS;
        if (contains(grid, BlockType.WOOD)) return BlockType.PLANKS;
        return null;
    }

    /** 是否存在某个 2×2 子区(任意位置)全为指定方块。 */
    private static boolean hasFull2x2Of(BlockType[][] g, BlockType t) {
        for (int r = 0; r <= 1; r++)
            for (int c = 0; c <= 1; c++)
                if (g[r][c] == t && g[r][c + 1] == t && g[r + 1][c] == t && g[r + 1][c + 1] == t)
                    return true;
        return false;
    }

    private static boolean contains(BlockType[][] g, BlockType t) {
        for (BlockType[] row : g)
            for (BlockType cell : row)
                if (cell == t) return true;
        return false;
    }
}