using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Windows.Forms;
using System.Linq;
using System.Runtime.InteropServices;

namespace XenonScreensaver {
    public class ScreensaverForm : Form {
        private bool isPreviewMode = false;
        private Point mouseLocation;
        private Timer timer;
        private float alpha = 0f;
        private bool isPrimary;

        public ScreensaverForm(Rectangle bounds, bool isPrimary) {
            this.Bounds = bounds;
            this.FormBorderStyle = FormBorderStyle.None;
            this.BackColor = Color.Black;
            this.TopMost = true;
            this.DoubleBuffered = true;
            this.isPrimary = isPrimary;
            this.Cursor = Cursors.Default;

            timer = new Timer();
            timer.Interval = 33; // ~30 fps
            timer.Tick += (s, e) => {
                if (alpha < 1f) {
                    alpha += 0.05f;
                    this.Invalidate();
                } else if (!isPrimary && DateTime.Now.Second == 0) {
                    // Update once a minute on the minute mark (or we can just invalidate every second)
                    this.Invalidate();
                } else if (!isPrimary) {
                    this.Invalidate();
                }
            };
            timer.Start();
        }

        protected override void OnLoad(EventArgs e) {
            base.OnLoad(e);
            Cursor.Hide();
            mouseLocation = Cursor.Position;
        }

        protected override void OnPaint(PaintEventArgs e) {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;

            // Draw background
            using (LinearGradientBrush brush = new LinearGradientBrush(this.ClientRectangle, Color.FromArgb(10, 10, 15), Color.FromArgb(20, 25, 40), 45f)) {
                g.FillRectangle(brush, this.ClientRectangle);
            }

            if (!isPrimary) {
                // Draw Clock
                string time = DateTime.Now.ToString("HH:mm:ss");
                string date = DateTime.Now.ToString("dddd, MMMM dd");
                
                int a = (int)(alpha * 255);
                if (a > 255) a = 255;
                
                using (Font fontTime = new Font("Segoe UI", 120, FontStyle.Bold))
                using (Font fontDate = new Font("Segoe UI Light", 32, FontStyle.Regular))
                using (SolidBrush textBrush = new SolidBrush(Color.FromArgb(a, 240, 240, 245)))
                using (SolidBrush dateBrush = new SolidBrush(Color.FromArgb(a, 180, 180, 190))) {
                    SizeF sizeTime = g.MeasureString(time, fontTime);
                    SizeF sizeDate = g.MeasureString(date, fontDate);

                    float cx = this.Width / 2f;
                    float cy = this.Height / 2f;

                    g.DrawString(time, fontTime, textBrush, cx - sizeTime.Width / 2, cy - sizeTime.Height / 2 - 20);
                    g.DrawString(date, fontDate, dateBrush, cx - sizeDate.Width / 2, cy + sizeTime.Height / 2);
                }
            }
        }

        protected override void OnMouseMove(MouseEventArgs e) {
            if (!isPreviewMode) {
                if (Math.Abs(Cursor.Position.X - mouseLocation.X) > 5 || 
                    Math.Abs(Cursor.Position.Y - mouseLocation.Y) > 5) {
                    Application.Exit();
                }
            }
        }

        protected override void OnKeyDown(KeyEventArgs e) {
            if (!isPreviewMode) Application.Exit();
        }

        protected override void OnMouseClick(MouseEventArgs e) {
            if (!isPreviewMode) Application.Exit();
        }
    }

    static class Program {
        [STAThread]
        static void Main(string[] args) {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            
            if (args.Length > 0 && args[0].ToLower().StartsWith("/p")) {
                Application.Exit();
            } else if (args.Length > 0 && args[0].ToLower().StartsWith("/c")) {
                MessageBox.Show("Xenon Ambient Screensaver Configuration.", "Xenon");
            } else {
                var screens = Screen.AllScreens;
                foreach (var screen in screens) {
                    var form = new ScreensaverForm(screen.Bounds, screen.Primary);
                    form.Show();
                }
                Application.Run();
            }
        }
    }
}
