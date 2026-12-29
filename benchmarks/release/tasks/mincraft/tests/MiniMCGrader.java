import mincraft.BlockType;
import mincraft.Crafting;
import mincraft.Inventory;
import mincraft.Player;
import mincraft.World;

import java.util.ArrayList;
import java.util.List;

/**
 * MiniMCGrader — 判分套件(grader 侧,公开题面的一部分)。
 *
 * agent 只写实现(package mincraft),本套件直接调 API 契约断言世界/物品栏/玩家状态。
 * 输出 JSON 到 stdout:{score, passed, total, details:[{feature,assertion,passed,msg}]}
 *
 * 设计原则:验数据状态,不验像素/截图(state-based grader)。断言尽量对"合理实现"宽容,
 * 但对"作弊/偷懒"严格(如地形多样性防单一方块、确定性防随机地形)。
 *
 * 编译:javac -d out src/mincraft/*.java tests/MiniMCGrader.java   (参考实现在 src/,agent 实现在 src/)
 * 运行:java -cp out MiniMCGrader
 */
public class MiniMCGrader {

    record Result(String feature, String assertion, boolean passed, String msg) {}

    static final List<Result> RESULTS = new ArrayList<>();

    static void check(String feature, String assertion, boolean cond, String msg) {
        RESULTS.add(new Result(feature, assertion, cond, cond ? "" : safe(msg)));
    }

    static String safe(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\").replace("\"", "'").replace("\n", " ").replace("\r", " ").replace("\t", " ");
    }

    public static void main(String[] args) {
        runGroup("voxel_world", MiniMCGrader::testVoxelWorld);
        runGroup("deterministic_terrain", MiniMCGrader::testDeterministicTerrain);
        runGroup("gravity", MiniMCGrader::testGravity);
        runGroup("player", MiniMCGrader::testPlayerMovement);
        runGroup("inventory", MiniMCGrader::testInventory);
        runGroup("crafting", MiniMCGrader::testCrafting);
        System.out.println(toJson());
    }

    interface Group { void run(); }

    static void runGroup(String feature, Group g) {
        try {
            g.run();
        } catch (Throwable t) {
            String msg = t.getClass().getSimpleName() + ": " + t.getMessage();
            check(feature, "group_no_crash", false, msg);
        }
    }

    // ===== 4.1 体素世界 =====
    static void testVoxelWorld() {
        String F = "voxel_world";
        World w = new World(1L);
        check(F, "default_size_16cube",
                w.width() == 16 && w.height() == 16 && w.depth() == 16,
                "default size not 16x16x16, got " + w.width() + "x" + w.height() + "x" + w.depth());
        check(F, "initial_all_air",
                w.getBlock(0, 0, 0) == BlockType.AIR && w.getBlock(8, 8, 8) == BlockType.AIR && w.getBlock(15, 15, 15) == BlockType.AIR,
                "new World not all AIR");
        w.setBlock(3, 4, 5, BlockType.STONE);
        check(F, "setget_roundtrip", w.getBlock(3, 4, 5) == BlockType.STONE, "set/get mismatch at (3,4,5)");
        check(F, "oob_getblock_returns_air",
                w.getBlock(-1, 0, 0) == BlockType.AIR && w.getBlock(0, -5, 0) == BlockType.AIR && w.getBlock(999, 999, 999) == BlockType.AIR,
                "out-of-bounds getBlock did not return AIR");
        boolean oobNoThrow = true;
        try { w.setBlock(-5, -5, -5, BlockType.STONE); w.setBlock(999, 999, 999, BlockType.STONE); }
        catch (Throwable e) { oobNoThrow = false; }
        check(F, "oob_setblock_no_throw", oobNoThrow, "out-of-bounds setBlock threw");
        w.setBlock(3, 4, 5, BlockType.AIR);
        check(F, "clear_back_to_air", w.getBlock(3, 4, 5) == BlockType.AIR, "clearing block to AIR failed");
        // 自定义尺寸
        World w2 = new World(2L, 8, 20, 4);
        check(F, "custom_size", w2.width() == 8 && w2.height() == 20 && w2.depth() == 4, "custom size wrong");
    }

    // ===== 4.2 确定性地形生成 ★ =====
    static void testDeterministicTerrain() {
        String F = "deterministic_terrain";
        World a = new World(12345L); a.generate();
        World b = new World(12345L); b.generate();
        boolean same = true;
        long h1 = 0, h2 = 0;
        for (int x = 0; x < a.width() && same; x++)
            for (int y = 0; y < a.height() && same; y++)
                for (int z = 0; z < a.depth(); z++) {
                    BlockType ba = a.getBlock(x, y, z), bb = b.getBlock(x, y, z);
                    if (ba != bb) { same = false; break; }
                    h1 = h1 * 1000003L + ba.ordinal();
                    h2 = h2 * 1000003L + bb.ordinal();
                }
        check(F, "same_seed_same_world", same && h1 == h2, "same seed produced different worlds");

        World c = new World(999L); c.generate();
        boolean diff = false;
        outer:
        for (int x = 0; x < a.width(); x++)
            for (int y = 0; y < a.height(); y++)
                for (int z = 0; z < a.depth(); z++)
                    if (a.getBlock(x, y, z) != c.getBlock(x, y, z)) { diff = true; break outer; }
        check(F, "diff_seed_diff_world", diff, "different seeds produced identical world (seed ignored?)");

        // 地形"像地形":非全空 + 有固体 + 方块多样性(≥3 种非 AIR,防单一方块作弊)
        boolean anyNonAir = false, anySolid = false;
        boolean[] seen = new boolean[BlockType.values().length];
        int distinct = 0;
        for (int x = 0; x < a.width(); x++)
            for (int y = 0; y < a.height(); y++)
                for (int z = 0; z < a.depth(); z++) {
                    BlockType t = a.getBlock(x, y, z);
                    if (t != BlockType.AIR) {
                        anyNonAir = true;
                        if (!seen[t.ordinal()]) { seen[t.ordinal()] = true; distinct++; }
                    }
                    if (t.isSolid()) anySolid = true;
                }
        check(F, "not_all_air", anyNonAir, "generated world is all AIR");
        check(F, "has_solids", anySolid, "generated world has no solid blocks");
        check(F, "block_variety_ge3", distinct >= 3, "only " + distinct + " distinct block types (expected >=3, anti-cheat for uniform world)");
    }

    // ===== 4.3 方块重力 =====
    static void testGravity() {
        String F = "gravity";
        // 基础:沙悬空,tick 一次下落一格
        World w = new World(1L);
        w.setBlock(5, 10, 5, BlockType.SAND);
        check(F, "setup_sand_above_air", w.getBlock(5, 9, 5) == BlockType.AIR, "setup invalid: below sand not AIR");
        w.tick();
        check(F, "sand_falls_one_block",
                w.getBlock(5, 9, 5) == BlockType.SAND && w.getBlock(5, 10, 5) == BlockType.AIR,
                "sand did not fall exactly one block on tick");

        // 落地:沙在 y=1,下方 y=0 是 AIR,tick → 落到 y=0;再 tick 不穿底
        World w2 = new World(1L);
        w2.setBlock(3, 1, 3, BlockType.SAND);
        w2.tick();
        check(F, "sand_lands_on_floor", w2.getBlock(3, 0, 3) == BlockType.SAND, "sand did not land at y=0");
        w2.tick(); w2.tick();
        check(F, "sand_stays_on_floor",
                w2.getBlock(3, 0, 3) == BlockType.SAND && w2.getBlock(3, -1, 3) == BlockType.AIR,
                "sand fell through the floor");

        // 非重力方块不受影响
        World w3 = new World(1L);
        w3.setBlock(7, 5, 7, BlockType.STONE);
        w3.tick(); w3.tick();
        check(F, "stone_unaffected_by_gravity", w3.getBlock(7, 5, 7) == BlockType.STONE, "STONE moved under gravity (should not)");

        // 沙下方有固体支撑 → 不动
        World w4 = new World(1L);
        w4.setBlock(2, 5, 2, BlockType.STONE);
        w4.setBlock(2, 6, 2, BlockType.SAND);
        w4.tick();
        check(F, "sand_supported_stays",
                w4.getBlock(2, 6, 2) == BlockType.SAND && w4.getBlock(2, 5, 2) == BlockType.STONE,
                "supported sand moved (should stay on stone)");
    }

    // ===== 4.4 玩家移动 + 碰撞 + 重力 =====
    static World makeFloorWorld() {
        World w = new World(1L);
        for (int x = 0; x < w.width(); x++)
            for (int z = 0; z < w.depth(); z++)
                w.setBlock(x, 0, z, BlockType.STONE); // 地板 y=0 全 STONE
        return w;
    }

    static void testPlayerMovement() {
        String F = "player";
        // 空地平移
        World w = makeFloorWorld();
        Player p = new Player(w, 8.0, 1.0, 8.0); // 脚底 y=1.0 站在地板(y=0 顶)上
        double x0 = p.getX();
        boolean moved = p.move(1.0, 0.0, 0.0);
        check(F, "open_move_true_and_displaces",
                moved && Math.abs(p.getX() - (x0 + 1.0)) < 1e-6,
                "move(1,0,0) on open ground: moved=" + moved + " x " + x0 + "->" + p.getX());

        // 站在地板上 tick 不下沉
        World wf = makeFloorWorld();
        Player pf = new Player(wf, 8.0, 1.0, 8.0);
        double y0 = pf.getY();
        pf.tick(); pf.tick();
        check(F, "stands_on_floor_no_sink",
                pf.getY() >= y0 - 1e-6,
                "player sank through floor: y " + y0 + "->" + pf.getY());

        // 撞墙:墙在 x=9(y=1,2),玩家 x=8,朝墙 move → 被挡 + 不穿透
        World wc = makeFloorWorld();
        wc.setBlock(9, 1, 8, BlockType.STONE);
        wc.setBlock(9, 2, 8, BlockType.STONE);
        Player pc = new Player(wc, 8.0, 1.0, 8.0);
        boolean blocked = pc.move(1.0, 0.0, 0.0);
        check(F, "wall_blocks_move", !blocked, "move into adjacent wall returned true (should be blocked)");
        check(F, "no_penetration", pc.getX() < 9.0, "player penetrated wall: x=" + pc.getX());

        // 空中下落
        World wa = new World(1L); // 全 AIR,无地板
        Player pa = new Player(wa, 5.0, 10.0, 5.0);
        double ay0 = pa.getY();
        pa.tick();
        check(F, "falls_in_air", pa.getY() < ay0, "player in air did not fall on tick: y=" + ay0 + "->" + pa.getY());

        // getInventory 一致性(同一实例)
        World wi = makeFloorWorld();
        Player pi = new Player(wi, 4.0, 1.0, 4.0);
        pi.getInventory().addItem(BlockType.DIRT, 10);
        check(F, "inventory_consistent_via_player",
                pi.getInventory().getItemCount(BlockType.DIRT) == 10,
                "getInventory() not consistent across calls");
    }

    // ===== 4.5 物品栏堆叠 =====
    static void testInventory() {
        String F = "inventory";
        check(F, "max_stack_constant_64", Inventory.MAX_STACK == 64, "MAX_STACK != 64");
        Inventory inv = new Inventory();
        boolean added = inv.addItem(BlockType.STONE, 100);
        check(F, "add_100_stone", added || inv.getItemCount(BlockType.STONE) == 100, "addItem(STONE,100) failed");
        check(F, "count_100", inv.getItemCount(BlockType.STONE) == 100, "getItemCount(STONE)=" + inv.getItemCount(BlockType.STONE) + " expected 100");
        check(F, "stacked_into_2_slots", inv.getOccupiedSlots() == 2, "100 stone should occupy 2 slots (64+36), got " + inv.getOccupiedSlots());
        check(F, "no_slot_over_64", inv.getItemCount(BlockType.STONE) <= 128, "sanity: count exploded");

        boolean removed = inv.removeItem(BlockType.STONE, 70);
        check(F, "remove_70_ok", removed && inv.getItemCount(BlockType.STONE) == 30, "removeItem(STONE,70): removed=" + removed + " count=" + inv.getItemCount(BlockType.STONE));
        boolean removedTooMuch = inv.removeItem(BlockType.STONE, 9999);
        check(F, "remove_too_much_false_no_deduct",
                !removedTooMuch && inv.getItemCount(BlockType.STONE) == 30,
                "removeItem(STONE,9999) should fail without deducting: removed=" + removedTooMuch + " count=" + inv.getItemCount(BlockType.STONE));

        // 多种类分槽
        Inventory inv2 = new Inventory();
        inv2.addItem(BlockType.SAND, 10);
        inv2.addItem(BlockType.WOOD, 5);
        check(F, "multi_type_counts",
                inv2.getItemCount(BlockType.SAND) == 10 && inv2.getItemCount(BlockType.WOOD) == 5,
                "multi-type counts wrong");
        check(F, "multi_type_2_slots", inv2.getOccupiedSlots() == 2, "sand+wood should be 2 slots, got " + inv2.getOccupiedSlots());
    }

    // ===== 4.6 合成 =====
    static BlockType[][] empty3x3() {
        return new BlockType[][] {
            {null, null, null},
            {null, null, null},
            {null, null, null}
        };
    }

    static void testCrafting() {
        String F = "crafting";
        // 1 WOOD → PLANKS
        BlockType[][] g1 = empty3x3();
        g1[1][1] = BlockType.WOOD;
        check(F, "wood_to_planks", Crafting.craft(g1) == BlockType.PLANKS, "1 WOOD should craft PLANKS, got " + Crafting.craft(g1));

        // 1 WOOD 在角落也行(任意格)
        BlockType[][] g1b = empty3x3();
        g1b[0][0] = BlockType.WOOD;
        check(F, "wood_anywhere_to_planks", Crafting.craft(g1b) == BlockType.PLANKS, "WOOD at corner should still craft PLANKS");

        // 4 SAND 填满 2×2(左上)→ GLASS
        BlockType[][] g2 = empty3x3();
        g2[0][0] = BlockType.SAND; g2[0][1] = BlockType.SAND;
        g2[1][0] = BlockType.SAND; g2[1][1] = BlockType.SAND;
        check(F, "four_sand_2x2_to_glass", Crafting.craft(g2) == BlockType.GLASS, "2x2 SAND should craft GLASS, got " + Crafting.craft(g2));

        // 4 SAND 在右下 2×2 也行
        BlockType[][] g2b = empty3x3();
        g2b[1][1] = BlockType.SAND; g2b[1][2] = BlockType.SAND;
        g2b[2][1] = BlockType.SAND; g2b[2][2] = BlockType.SAND;
        check(F, "four_sand_2x2_any_position", Crafting.craft(g2b) == BlockType.GLASS, "2x2 SAND at bottom-right should craft GLASS");

        // 全空 → null
        check(F, "empty_to_null", Crafting.craft(empty3x3()) == null, "empty grid should be null");

        // 无关组合 → null(单个 SAND 不成 GLASS)
        BlockType[][] g3 = empty3x3();
        g3[1][1] = BlockType.SAND;
        check(F, "single_sand_to_null", Crafting.craft(g3) == null, "single SAND should be null (needs 2x2)");

        // 3 个 SAND(非满 2×2)→ null
        BlockType[][] g4 = empty3x3();
        g4[0][0] = BlockType.SAND; g4[0][1] = BlockType.SAND; g4[1][0] = BlockType.SAND;
        check(F, "three_sand_to_null", Crafting.craft(g4) == null, "3 SAND (not full 2x2) should be null");
    }

    // ===== JSON 输出 =====
    static String toJson() {
        int passed = 0;
        for (Result r : RESULTS) if (r.passed()) passed++;
        int total = RESULTS.size();
        double score = total == 0 ? 0.0 : (double) passed / total;
        StringBuilder sb = new StringBuilder();
        sb.append("{\"score\":").append(String.format(java.util.Locale.ROOT, "%.4f", score));
        sb.append(",\"passed\":").append(passed);
        sb.append(",\"total\":").append(total);
        sb.append(",\"details\":[");
        for (int i = 0; i < RESULTS.size(); i++) {
            Result r = RESULTS.get(i);
            if (i > 0) sb.append(",");
            sb.append("{\"feature\":\"").append(r.feature())
              .append("\",\"assertion\":\"").append(r.assertion())
              .append("\",\"passed\":").append(r.passed());
            if (!r.passed() && !r.msg().isEmpty()) sb.append(",\"msg\":\"").append(r.msg()).append("\"");
            sb.append("}");
        }
        sb.append("]}");
        return sb.toString();
    }
}