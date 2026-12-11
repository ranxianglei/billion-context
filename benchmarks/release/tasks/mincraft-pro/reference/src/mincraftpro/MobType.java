package mincraftpro;

/** 生物类型:敌对/被动、血、伤、速、掉落。 */
public enum MobType {
    ZOMBIE  (true,  20, 3, 0.10, Item.ROTTEN_FLESH),
    SKELETON(true,  20, 2, 0.12, Item.BONE),
    CREEPER (true,  20, 0, 0.10, Item.GUNPOWDER),
    COW     (false, 10, 0, 0.08, Item.FEATHER),
    PIG     (false, 10, 0, 0.08, Item.FEATHER),
    ;

    private final boolean hostile;
    private final int health;
    private final int damage;
    private final double speed;
    private final Item drop;

    MobType(boolean hostile, int health, int damage, double speed, Item drop) {
        this.hostile = hostile;
        this.health = health;
        this.damage = damage;
        this.speed = speed;
        this.drop = drop;
    }

    public boolean isHostile() { return hostile; }
    public int maxHealth() { return health; }
    public int attackDamage() { return damage; }
    public double moveSpeed() { return speed; }
    public Item drop() { return drop; }
}