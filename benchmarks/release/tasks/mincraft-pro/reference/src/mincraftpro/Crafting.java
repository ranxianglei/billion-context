package mincraftpro;

/** 合成台:3×3 形状配方(平移不变)+ 工具耐久表。 */
public final class Crafting {

    // 工具满耐久(原版风格简化值)
    public static int maxDurability(Item tool) {
        switch (tool) {
            case WOODEN_PICKAXE: case WOODEN_SWORD: case WOODEN_AXE: case WOODEN_SHOVEL: return 59;
            case STONE_PICKAXE: return 131;
            case IRON_PICKAXE: case IRON_SWORD: return 250;
            case DIAMOND_PICKAXE: case DIAMOND_SWORD: return 1561;
            default: return 0;
        }
    }

    private static Item itemAt(ItemStack[][] g, int r, int c) {
        if (r < 0 || r > 2 || c < 0 || c > 2) return null;
        ItemStack s = g[r][c];
        return s == null ? null : s.getItem();
    }

    /** 3×3 合成。grid[r][c] null=空。返回结果或 null。 */
    public static ItemStack craft(ItemStack[][] grid) {
        if (grid == null || grid.length != 3 || grid[0].length != 3) return null;
        int itemCount = 0;
        for (int r = 0; r < 3; r++) for (int c = 0; c < 3; c++) if (grid[r][c] != null) itemCount++;
        if (itemCount == 0) return null;

        // 木 → 4 木板(任意格 1 个 OAK_LOG)
        if (itemCount == 1) {
            for (int r = 0; r < 3; r++) for (int c = 0; c < 3; c++)
                if (grid[r][c] != null && grid[r][c].getItem() == Item.OAK_LOG)
                    return new ItemStack(Item.PLANKS, 4);
            return null;
        }

        // 镐:某行连续 3 个相同材料 + 中列下方 2 棍
        for (int r = 0; r <= 0; r++) { // 材料行(归一化后在顶行)
            for (int c = 0; c + 2 <= 2; c++) {
                Item m0 = itemAt(grid, r, c), m1 = itemAt(grid, r, c + 1), m2 = itemAt(grid, r, c + 2);
                if (m0 == null || m0 != m1 || m1 != m2) continue;
                int cc = c + 1; // 中列
                if (itemAt(grid, r + 1, cc) == Item.STICK && itemAt(grid, r + 2, cc) == Item.STICK) {
                    Item pick = pickFrom(m0);
                    if (pick != null) return new ItemStack(pick, 1);
                }
            }
        }

        // 剑:某列竖排 2 个相同材料 + 下方 1 棍
        for (int c = 0; c < 3; c++) {
            for (int r = 0; r + 1 <= 2; r++) {
                Item t0 = itemAt(grid, r, c), t1 = itemAt(grid, r + 1, c);
                if (t0 == null || t0 != t1) continue;
                if (itemAt(grid, r + 2, c) == Item.STICK) {
                    Item sword = swordFrom(t0);
                    if (sword != null) return new ItemStack(sword, 1);
                }
            }
        }
        return null;
    }

    private static Item pickFrom(Item m) {
        if (m == Item.PLANKS) return Item.WOODEN_PICKAXE;
        if (m == Item.COBBLESTONE) return Item.STONE_PICKAXE;
        if (m == Item.IRON_INGOT) return Item.IRON_PICKAXE;
        if (m == Item.DIAMOND) return Item.DIAMOND_PICKAXE;
        return null;
    }

    private static Item swordFrom(Item m) {
        if (m == Item.PLANKS) return Item.WOODEN_SWORD;
        if (m == Item.IRON_INGOT) return Item.IRON_SWORD;
        if (m == Item.DIAMOND) return Item.DIAMOND_SWORD;
        return null;
    }
}