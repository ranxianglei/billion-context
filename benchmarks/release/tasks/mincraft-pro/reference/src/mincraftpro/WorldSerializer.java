package mincraftpro;

/** 存档:World + Player 序列化为字符串,round-trip 必须还原(逐块/玩家状态/时间)。 */
public final class WorldSerializer {
    private WorldSerializer() {}

    public static final class LoadResult {
        public final World world;
        public final Player player;
        public LoadResult(World world, Player player) { this.world = world; this.player = player; }
    }

    public static String save(World w, Player p) {
        StringBuilder sb = new StringBuilder();
        sb.append("MCPS v1\n");
        sb.append(w.seed()).append('\n');
        sb.append(w.getTime()).append('\n');
        sb.append(w.chunksX()).append(' ').append(w.chunksZ()).append('\n');
        int W = w.widthInBlocks(), H = w.height(), D = w.depthInBlocks();
        sb.append(W).append(' ').append(H).append(' ').append(D).append('\n');
        // 全体块,y-major(x 主序),逗号分隔 ordinal
        boolean first = true;
        for (int y = 0; y < H; y++)
            for (int z = 0; z < D; z++)
                for (int x = 0; x < W; x++) {
                    if (!first) sb.append(',');
                    sb.append(w.getBlock(x, y, z).ordinal());
                    first = false;
                }
        sb.append('\n');
        // 玩家
        sb.append(p.getX()).append(' ').append(p.getY()).append(' ').append(p.getZ()).append(' ')
          .append(p.getHealth()).append(' ').append(p.getHunger()).append('\n');
        ItemStack held = p.getHeldItem();
        if (held == null) sb.append("-1\n");
        else sb.append(held.getItem().ordinal()).append(' ').append(held.getCount()).append(' ').append(held.getDamage()).append('\n');
        // 物品栏(非空槽)
        java.util.List<Object[]> slots = p.getInventory().exportSlots();
        sb.append(slots.size()).append('\n');
        for (Object[] s : slots) {
            sb.append(s[0]).append(' ').append(Item.valueOf((String) s[1]).ordinal()).append(' ')
              .append(s[2]).append(' ').append(s[3]).append('\n');
        }
        return sb.toString();
    }

    public static LoadResult load(String data) {
        if (data == null) return null;
        String[] lines = data.split("\n");
        int li = 0;
        if (!lines[li].equals("MCPS v1")) return null;
        li++;
        long seed = Long.parseLong(lines[li].trim()); li++;
        long time = Long.parseLong(lines[li].trim()); li++;
        String[] cxd = lines[li].trim().split(" "); li++;
        int chunksX = Integer.parseInt(cxd[0]), chunksZ = Integer.parseInt(cxd[1]);
        String[] whd = lines[li].trim().split(" "); li++;
        int W = Integer.parseInt(whd[0]), H = Integer.parseInt(whd[1]), D = Integer.parseInt(whd[2]);

        World w = new World(seed, chunksX, chunksZ);
        // 读块(y-major)
        String blockData = lines[li].trim(); li++;
        if (!blockData.isEmpty()) {
            String[] ords = blockData.split(",");
            int i = 0;
            for (int y = 0; y < H; y++)
                for (int z = 0; z < D; z++)
                    for (int x = 0; x < W; x++) {
                        if (i >= ords.length) break;
                        int ord = Integer.parseInt(ords[i]);
                        w.setBlock(x, y, z, Item.values()[ord]);
                        i++;
                    }
        }
        w.setTime(time);

        // 玩家
        String[] pp = lines[li].trim().split(" "); li++;
        double px = Double.parseDouble(pp[0]), py = Double.parseDouble(pp[1]), pz = Double.parseDouble(pp[2]);
        int health = Integer.parseInt(pp[3]), hunger = Integer.parseInt(pp[4]);
        Player p = new Player(w, px, py, pz);
        p.setHealthRaw(health);
        p.setHungerRaw(hunger);

        // heldItem
        String heldLine = lines[li].trim(); li++;
        if (!heldLine.equals("-1")) {
            String[] hh = heldLine.split(" ");
            p.setHeldItem(new ItemStack(Item.values()[Integer.parseInt(hh[0])],
                    Integer.parseInt(hh[1]), Integer.parseInt(hh[2])));
        }

        // 物品栏
        int nSlots = Integer.parseInt(lines[li].trim()); li++;
        java.util.List<Object[]> rows = new java.util.ArrayList<>();
        for (int i = 0; i < nSlots; i++) {
            String[] ss = lines[li].trim().split(" "); li++;
            rows.add(new Object[]{Integer.parseInt(ss[0]), Item.values()[Integer.parseInt(ss[1])].name(),
                    Integer.parseInt(ss[2]), Integer.parseInt(ss[3])});
        }
        p.getInventory().importSlots(rows);

        return new LoadResult(w, p);
    }
}