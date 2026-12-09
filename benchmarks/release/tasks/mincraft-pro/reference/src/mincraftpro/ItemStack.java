package mincraftpro;

/** 物品栈:item + count + 耐久(damage)。 */
public final class ItemStack {
    private Item item;
    private int count;
    private int damage;

    public ItemStack(Item item, int count) {
        this(item, count, 0);
    }

    public ItemStack(Item item, int count, int damage) {
        this.item = item;
        this.count = count;
        this.damage = damage;
    }

    public Item getItem() { return item; }
    public int getCount() { return count; }
    public void setCount(int n) { this.count = n; }
    public int getDamage() { return damage; }
    public void setDamage(int d) { this.damage = d; }

    public boolean isSame(ItemStack o) {
        return o != null && o.item == this.item && o.damage == this.damage;
    }

    public int getMaxStack() { return item == null ? 64 : item.maxStack(); }

    @Override
    public String toString() { return item + "x" + count + (damage != 0 ? "@" + damage : ""); }
}