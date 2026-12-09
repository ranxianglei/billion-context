package mincraftpro;

import java.util.ArrayDeque;

/** 光照引擎:天空光(垂直,透明=15/不透明=0)+ 点光源 BFS(TORCH/LAVA,每格 -1)。 */
public final class LightEngine {
    private LightEngine() {}

    private static final int[][] SIX = {{1,0,0},{-1,0,0},{0,1,0},{0,-1,0},{0,0,1},{0,0,-1}};

    private static int idx(int x, int y, int z, int W, int H, int D) { return (y * D + z) * W + x; }

    /** 计算并缓存光照图到 world;返回被点亮的格子数。 */
    public static int computeLight(World w) {
        int W = w.widthInBlocks(), H = w.height(), D = w.depthInBlocks();
        int[] light = new int[W * H * D];

        // 天空光:每列自顶向下,透明保持 15,遇不透明固体归 0(该固体仍受上方 15 照)
        for (int x = 0; x < W; x++)
            for (int z = 0; z < D; z++) {
                int lv = 15;
                for (int y = H - 1; y >= 0; y--) {
                    int i = idx(x, y, z, W, H, D);
                    if (lv > light[i]) light[i] = lv;
                    if (w.getBlock(x, y, z).isSolid()) lv = 0;
                }
            }

        // 点光源 BFS
        ArrayDeque<int[]> queue = new ArrayDeque<>();
        for (int x = 0; x < W; x++)
            for (int y = 0; y < H; y++)
                for (int z = 0; z < D; z++) {
                    int lvl = w.getBlock(x, y, z).lightLevel();
                    if (lvl > 0) {
                        int i = idx(x, y, z, W, H, D);
                        if (lvl > light[i]) { light[i] = lvl; queue.add(new int[]{x, y, z, lvl}); }
                    }
                }
        while (!queue.isEmpty()) {
            int[] cur = queue.poll();
            int cx = cur[0], cy = cur[1], cz = cur[2], cl = cur[3];
            if (cl <= 1) continue;
            for (int[] d : SIX) {
                int nx = cx + d[0], ny = cy + d[1], nz = cz + d[2];
                if (nx < 0 || nx >= W || ny < 0 || ny >= H || nz < 0 || nz >= D) continue;
                int i = idx(nx, ny, nz, W, H, D);
                int nl = cl - 1;
                if (nl > light[i]) { light[i] = nl; queue.add(new int[]{nx, ny, nz, nl}); }
            }
        }

        w.setLightMap(light);
        int lit = 0;
        for (int v : light) if (v > 0) lit++;
        return lit;
    }

    public static int lightAt(World w, int x, int y, int z) {
        int[] light = w.lightMap();
        if (light == null) return 0;
        int W = w.widthInBlocks(), H = w.height(), D = w.depthInBlocks();
        if (x < 0 || x >= W || y < 0 || y >= H || z < 0 || z >= D) return 0;
        return light[idx(x, y, z, W, H, D)];
    }
}