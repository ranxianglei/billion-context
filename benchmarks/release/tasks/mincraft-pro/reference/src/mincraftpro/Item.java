package mincraftpro;

/**
 * 统一物品/方块注册表。方块也是物品;世界体素存 Item。
 * 构造参数:placeable, hardness(<0 不可破坏), requiredTool, light(0..15),
 *           gravity, flammable, liquid。掉落用 dropAs() 的 switch(枚举常量不能在构造器自引用)。
 */
public enum Item {
    // ===== 可放置方块 =====
    AIR        (false, 0f,   ToolType.NONE,    0,  false, false, false),
    STONE      (true,  1.5f, ToolType.PICKAXE, 0,  false, false, false),
    COBBLESTONE(true,  2f,   ToolType.PICKAXE, 0,  false, false, false),
    DIRT       (true,  0.5f, ToolType.SHOVEL,  0,  false, false, false),
    GRASS      (true,  0.6f, ToolType.SHOVEL,  0,  false, false, false),
    SAND       (true,  0.5f, ToolType.SHOVEL,  0,  true,  false, false),
    GRAVEL     (true,  0.6f, ToolType.SHOVEL,  0,  true,  false, false),
    SANDSTONE  (true,  0.8f, ToolType.PICKAXE, 0,  false, false, false),
    WATER      (false, 0f,   ToolType.NONE,    0,  false, false, true),
    LAVA       (false, 0f,   ToolType.NONE,    15, false, false, true),
    OAK_LOG    (true,  2f,   ToolType.AXE,     0,  false, true,  false),
    OAK_LEAVES (true,  0.2f, ToolType.NONE,    0,  false, true,  false),
    PLANKS     (true,  2f,   ToolType.AXE,     0,  false, true,  false),
    GLASS      (true,  0.3f, ToolType.NONE,    0,  false, false, false),
    BEDROCK    (true,  -1f,  ToolType.NONE,    0,  false, false, false),
    COAL_ORE   (true,  3f,   ToolType.PICKAXE, 0,  false, false, false),
    IRON_ORE   (true,  3f,   ToolType.PICKAXE, 0,  false, false, false),
    DIAMOND_ORE(true,  3f,   ToolType.PICKAXE, 0,  false, false, false),
    SNOW       (true,  0.1f, ToolType.SHOVEL,  0,  false, false, false),
    ICE        (true,  0.5f, ToolType.PICKAXE, 0,  false, false, false),
    CACTUS     (true,  0.4f, ToolType.AXE,     0,  false, false, false),
    TORCH      (true,  0f,   ToolType.NONE,    14, false, false, false),
    FURNACE    (true,  3.5f, ToolType.PICKAXE, 0,  false, false, false),
    CRAFTING_TABLE(true,2.5f,ToolType.AXE,     0,  false, false, false),

    // ===== 非放置物品(材料/食物/工具)=====
    STICK      (false, 0f,   ToolType.NONE,    0, false, false, false),
    COAL       (false, 0f,   ToolType.NONE,    0, false, false, false),
    IRON_INGOT (false, 0f,   ToolType.NONE,    0, false, false, false),
    DIAMOND    (false, 0f,   ToolType.NONE,    0, false, false, false),
    APPLE      (false, 0f,   ToolType.NONE,    0, false, false, false),
    BREAD      (false, 0f,   ToolType.NONE,    0, false, false, false),
    FEATHER    (false, 0f,   ToolType.NONE,    0, false, false, false),
    GUNPOWDER  (false, 0f,   ToolType.NONE,    0, false, false, false),
    BONE       (false, 0f,   ToolType.NONE,    0, false, false, false),
    ROTTEN_FLESH(false,0f,   ToolType.NONE,    0, false, false, false),

    WOODEN_PICKAXE (false,0f,ToolType.PICKAXE, 0, false, false, false),
    STONE_PICKAXE  (false,0f,ToolType.PICKAXE, 0, false, false, false),
    IRON_PICKAXE   (false,0f,ToolType.PICKAXE, 0, false, false, false),
    DIAMOND_PICKAXE(false,0f,ToolType.PICKAXE, 0, false, false, false),
    WOODEN_SWORD   (false,0f,ToolType.SWORD,   0, false, false, false),
    IRON_SWORD     (false,0f,ToolType.SWORD,   0, false, false, false),
    DIAMOND_SWORD  (false,0f,ToolType.SWORD,   0, false, false, false),
    WOODEN_AXE     (false,0f,ToolType.AXE,     0, false, false, false),
    WOODEN_SHOVEL  (false,0f,ToolType.SHOVEL,  0, false, false, false),
    ;

    private final boolean placeable;
    private final float hardness;
    private final ToolType tool;
    private final int light;
    private final boolean gravity;
    private final boolean flammable;
    private final boolean liquid;

    Item(boolean placeable, float hardness, ToolType tool, int light,
         boolean gravity, boolean flammable, boolean liquid) {
        this.placeable = placeable;
        this.hardness = hardness;
        this.tool = tool;
        this.light = light;
        this.gravity = gravity;
        this.flammable = flammable;
        this.liquid = liquid;
    }

    public boolean isPlaceable() { return placeable; }
    public boolean isSolid() { return placeable && !liquid; }
    public boolean isLiquid() { return liquid; }
    public boolean hasGravity() { return gravity; }
    public boolean isFlammable() { return flammable; }
    public int lightLevel() { return light; }
    public float hardness() { return hardness; }
    public ToolType requiredTool() { return tool; }
    public int maxStack() { return isTool() ? 1 : 64; }
    public boolean isTool() { return tool != ToolType.NONE && !placeable; }

    /** 挖掘掉落物(枚举常量不能在构造器自引用,故用 switch)。 */
    public Item dropAs() {
        switch (this) {
            case STONE: return COBBLESTONE;
            case GRASS: return DIRT;
            case COAL_ORE: return COAL;
            case DIAMOND_ORE: return DIAMOND;
            case GLASS: case ICE: return null;
            case AIR: case WATER: case LAVA: case BEDROCK: return null;
            default: return this;
        }
    }
}