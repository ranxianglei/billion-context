// renderer/VoxelRenderer.java — 判分器侧的确定性体素渲染器(视觉附加分用,不进核心总分)。
//
// 纯 JDK(java.awt / javax.imageio),无第三方依赖;headless 可跑(BufferedImage 离屏渲染)。
// 读 World 全量方块,等轴测(2:1)投影 → PNG。同世界同 seed → 同图(确定性,供 A/B 配对比较)。
// 绘制顺序:按列(x+z 升序,远→近),列内 y 升序(底→顶)——painter's algorithm,近处后画覆盖远处。
//
// 用法(standalone): java VoxelRenderer <seed> <outPng> [w h d]
//   默认 seed=12345, world=16x16x16;调 World(seed,w,h,d).generate() 后渲染地形。
import mincraft.*;
import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.image.BufferedImage;
import java.io.File;
import javax.imageio.ImageIO;

public class VoxelRenderer {
    static final int U = 16;        // 顶面菱形半宽(px)
    static final int BLOCK_H = 16;  // 竖直棱柱高(px)
    static final int MARGIN = 40;   // 画布留白
    static final Color SKY = new Color(150, 190, 235);

    public static void main(String[] args) throws Exception {
        System.setProperty("java.awt.headless", "true");
        long seed = args.length > 0 ? Long.parseLong(args[0]) : 12345L;
        String out = args.length > 1 ? args[1] : "render.png";
        int w = args.length > 2 ? Integer.parseInt(args[2]) : 16;
        int h = args.length > 3 ? Integer.parseInt(args[3]) : 16;
        int d = args.length > 4 ? Integer.parseInt(args[4]) : 16;
        World world = new World(seed, w, h, d);
        world.generate();
        File png = render(world, new File(out));
        System.out.println("{\"png\":\"" + png.getPath() + "\",\"world\":\"" + w + "x" + h + "x" + d
                + "\",\"seed\":" + seed + ",\"bytes\":" + png.length() + "}");
    }

    public static File render(World world, File out) throws Exception {
        int w = world.width(), h = world.height(), d = world.depth();
        // 第一遍:算屏幕包围盒(只统计非 AIR)
        int minX = Integer.MAX_VALUE, maxX = Integer.MIN_VALUE;
        int minY = Integer.MAX_VALUE, maxY = Integer.MIN_VALUE;
        boolean any = false;
        for (int y = 0; y < h; y++)
            for (int x = 0; x < w; x++)
                for (int z = 0; z < d; z++) {
                    if (world.getBlock(x, y, z) == BlockType.AIR) continue;
                    any = true;
                    int cx = (x - z) * U, cy = (x + z) * (U / 2) - y * BLOCK_H;
                    minX = Math.min(minX, cx - U); maxX = Math.max(maxX, cx + U);
                    minY = Math.min(minY, cy - U / 2); maxY = Math.max(maxY, cy + U / 2 + BLOCK_H);
                }
        if (!any) { minX = 0; maxX = 2 * U; minY = 0; maxY = 2 * U; } // 空世界也出图(纯天空)
        int cw = (maxX - minX) + 2 * MARGIN, ch = (maxY - minY) + 2 * MARGIN;
        BufferedImage img = new BufferedImage(cw, ch, BufferedImage.TYPE_INT_RGB);
        Graphics2D g = img.createGraphics();
        g.setRenderingHint(java.awt.RenderingHints.KEY_ANTIALIASING,
                java.awt.RenderingHints.VALUE_ANTIALIAS_OFF); // 关抗锯齿→确定性像素
        g.setColor(SKY);
        g.fillRect(0, 0, cw, ch);
        int ox = -minX + MARGIN, oy = -minY + MARGIN;
        // 第二遍:painter's algorithm。列按 x+z 升序(远→近),列内 y 升序(底→顶)。
        int maxS = (w - 1) + (d - 1);
        for (int s = 0; s <= maxS; s++) {
            for (int x = 0; x < w; x++) {
                int z = s - x;
                if (z < 0 || z >= d) continue;
                for (int y = 0; y < h; y++) {
                    BlockType b = world.getBlock(x, y, z);
                    if (b == BlockType.AIR) continue;
                    drawCube(g, x, y, z, b, ox, oy);
                }
            }
        }
        g.dispose();
        ImageIO.write(img, "png", out);
        return out;
    }

    // 画一个立方体的三个可见面:顶(菱形)+ 左(平行四边形)+ 右(平行四边形),各自明暗着色。
    static void drawCube(Graphics2D g, int x, int y, int z, BlockType b, int ox, int oy) {
        int cx = (x - z) * U + ox;
        int cy = (x + z) * (U / 2) - y * BLOCK_H + oy;
        int halfU = U / 2;
        Color base = baseColor(b);
        Color left = shade(base, 0.72);
        Color right = shade(base, 0.55);
        // 左面:西顶点(cx-U,cy)→南顶点(cx,cy+halfU),向下延伸 BLOCK_H
        g.setColor(left);
        g.fillPolygon(new int[] { cx - U, cx, cx, cx - U },
                new int[] { cy, cy + halfU, cy + halfU + BLOCK_H, cy + BLOCK_H }, 4);
        // 右面:南顶点(cx,cy+halfU)→东顶点(cx+U,cy),向下延伸 BLOCK_H
        g.setColor(right);
        g.fillPolygon(new int[] { cx, cx + U, cx + U, cx },
                new int[] { cy + halfU, cy, cy + BLOCK_H, cy + halfU + BLOCK_H }, 4);
        // 顶面:菱形 北(cx,cy-halfU) 东(cx+U,cy) 南(cx,cy+halfU) 西(cx-U,cy)
        g.setColor(base);
        g.fillPolygon(new int[] { cx, cx + U, cx, cx - U },
                new int[] { cy - halfU, cy, cy + halfU, cy }, 4);
    }

    static Color baseColor(BlockType b) {
        switch (b) {
            case STONE:    return new Color(130, 130, 130);
            case DIRT:     return new Color(140, 100, 70);
            case GRASS:    return new Color(105, 175, 65);
            case SAND:     return new Color(222, 214, 165);
            case WATER:    return new Color(70, 130, 220);
            case WOOD:     return new Color(110, 85, 55);
            case LEAVES:   return new Color(70, 130, 60);
            case BEDROCK:  return new Color(70, 70, 70);
            case PLANKS:   return new Color(165, 125, 75);
            case GLASS:    return new Color(190, 225, 245);
            default:       return new Color(255, 0, 255); // AIR 不该到这;洋红便于 debug
        }
    }

    static Color shade(Color c, double f) {
        return new Color(clamp((int) (c.getRed() * f)), clamp((int) (c.getGreen() * f)), clamp((int) (c.getBlue() * f)));
    }

    static int clamp(int v) { return Math.max(0, Math.min(255, v)); }
}