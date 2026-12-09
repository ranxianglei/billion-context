package mincraftpro;

import java.util.ArrayList;
import java.util.List;

/** 物品栏:9 快捷栏 + 27 主包 + 4 护甲 + 1 副手 = 41 槽。先堆叠再占新槽。 */
public final class Inventory {
    public static final int HOTBAR = 9;
    public static final int MAIN = 27;
    public static final int ARMOR = 4;
    public static final int OFFHAND = 1;
    public static final int SLOTS = HOTBAR + MAIN + ARMOR + OFFHAND; // 41

    private final ItemStack[] slots = new ItemStack[SLOTS];

    public int getItemCount(Item item) {
        int n = 0;
        for (ItemStack s : slots) if (s != null && s.getItem() == item) n += s.getCount();
        return n;
    }

    public boolean addItem(Item item, int count) {
        if (item == null || count <= 0) return count == 0;
        int max = item.maxStack();
        int left = count;
        // 先堆叠已有同类未满槽
        for (int i = 0; i < SLOTS && left > 0; i++) {
            ItemStack s = slots[i];
            if (s != null && s.getItem() == item && s.getCount() < max) {
                int add = Math.min(left, max - s.getCount());
                s.setCount(s.getCount() + add);
                left -= add;
            }
        }
        // 再填空槽
        for (int i = 0; i < SLOTS && left > 0; i++) {
            if (slots[i] == null) {
                int add = Math.min(left, max);
                slots[i] = new ItemStack(item, add);
                left -= add;
            }
        }
        return left == 0;
    }

    public boolean removeItem(Item item, int count) {
        if (item == null || count <= 0) return count == 0;
        if (getItemCount(item) < count) return false; // 先查够不够,不够不扣
        int left = count;
        for (int i = 0; i < SLOTS && left > 0; i++) {
            ItemStack s = slots[i];
            if (s != null && s.getItem() == item) {
                int take = Math.min(left, s.getCount());
                s.setCount(s.getCount() - take);
                left -= take;
                if (s.getCount() == 0) slots[i] = null;
            }
        }
        return true;
    }

    public int getOccupiedSlots() {
        int n = 0;
        for (ItemStack s : slots) if (s != null) n++;
        return n;
    }

    public ItemStack getSlot(int i) { return (i >= 0 && i < SLOTS) ? slots[i] : null; }
    public void setSlot(int i, ItemStack s) { if (i >= 0 && i < SLOTS) slots[i] = s; }

    /** 供序列化:返回非空槽的 (index,item,count,damage)。 */
    public List<Object[]> exportSlots() {
        List<Object[]> out = new ArrayList<>();
        for (int i = 0; i < SLOTS; i++)
            if (slots[i] != null)
                out.add(new Object[]{i, slots[i].getItem().name(), slots[i].getCount(), slots[i].getDamage()});
        return out;
    }

    public void importSlots(List<Object[]> rows) {
        for (Object[] r : rows) {
            int i = (Integer) r[0];
            Item it = Item.valueOf((String) r[1]);
            int c = (Integer) r[2];
            int d = (Integer) r[3];
            if (i >= 0 && i < SLOTS) slots[i] = new ItemStack(it, c, d);
        }
    }
}