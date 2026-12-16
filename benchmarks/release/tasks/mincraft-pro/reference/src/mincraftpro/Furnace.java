package mincraftpro;

/** 熔炉:冶炼映射 + 燃料燃烧值。 */
public final class Furnace {

    /** 冶炼:输入物品 → 输出物品(无配方返回 null)。 */
    public static Item smelt(Item in) {
        if (in == null) return null;
        switch (in) {
            case IRON_ORE: return Item.IRON_INGOT;
            case SAND: return Item.GLASS;
            case COBBLESTONE: return Item.STONE;
            case OAK_LOG: return Item.COAL; // 烧炭(可选)
            default: return null;
        }
    }

    /** 燃料燃烧值(0=非燃料)。 */
    public static int fuelValue(Item fuel) {
        if (fuel == null) return 0;
        switch (fuel) {
            case COAL: return 8;
            case OAK_LOG: return 2;
            case PLANKS: return 1;
            default: return 0;
        }
    }
}