package mincraft;

/** 方块枚举。契约:AIR 和 WATER 非固体,其余皆固体。 */
public enum BlockType {
    AIR, STONE, DIRT, GRASS, SAND, WATER, WOOD, LEAVES, BEDROCK, PLANKS, GLASS;

    public boolean isSolid() {
        return this != AIR && this != WATER;
    }
}