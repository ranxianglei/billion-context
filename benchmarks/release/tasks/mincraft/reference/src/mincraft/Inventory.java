package mincraft;

/** 物品栏:36 槽,每槽最多堆叠 64 同类方块。 */
public final class Inventory {
    public static final int MAX_STACK = 64;
    public static final int SLOTS = 36;

    private final BlockType[] slotType = new BlockType[SLOTS];
    private final int[] slotCount = new int[SLOTS];

    /** 优先堆叠到已有同类槽,再填空槽。全部放下返回 true;一点都放不下返回 false。 */
    public boolean addItem(BlockType t, int count) {
        if (t == null || count <= 0) return count == 0;
        // 先堆叠到已有同类未满槽
        for (int i = 0; i < SLOTS; i++) {
            if (slotType[i] == t && slotCount[i] < MAX_STACK) {
                int add = Math.min(count, MAX_STACK - slotCount[i]);
                slotCount[i] += add;
                count -= add;
                if (count == 0) return true;
            }
        }
        // 再填空槽
        for (int i = 0; i < SLOTS; i++) {
            if (slotType[i] == null) {
                int add = Math.min(count, MAX_STACK);
                slotType[i] = t;
                slotCount[i] = add;
                count -= add;
                if (count == 0) return true;
            }
        }
        return count == 0; // 放不下剩余则 false
    }

    public int getItemCount(BlockType t) {
        int n = 0;
        for (int i = 0; i < SLOTS; i++) if (slotType[i] == t) n += slotCount[i];
        return n;
    }

    /** 够则扣减返回 true;不够返回 false 且不扣任何。 */
    public boolean removeItem(BlockType t, int count) {
        if (count <= 0) return true;
        if (getItemCount(t) < count) return false;
        int remaining = count;
        for (int i = 0; i < SLOTS && remaining > 0; i++) {
            if (slotType[i] == t) {
                int take = Math.min(remaining, slotCount[i]);
                slotCount[i] -= take;
                remaining -= take;
                if (slotCount[i] == 0) { slotType[i] = null; slotCount[i] = 0; }
            }
        }
        return true;
    }

    public int getOccupiedSlots() {
        int n = 0;
        for (int i = 0; i < SLOTS; i++) if (slotType[i] != null) n++;
        return n;
    }
}