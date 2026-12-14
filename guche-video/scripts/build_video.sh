#!/bin/bash
# 用法: bash build_template.sh <抠图PNG路径> <品名文字> <输出目录> [抠图裁切参数w:h:x:y]
set -e
CUT="$1"
CAP="$2"
OUT="$3"
CROPPARAMS="${4:-}"

FF="E:/ecom_tools/bin/ffmpeg.exe"
FONT="C\\\\:/Windows/Fonts/msyhbd.ttc"
BASEDIR="D:/mixout/_template_assets"
SC="$OUT/_scenes"
mkdir -p "$OUT" "$SC" "$BASEDIR"

if [ -n "$CROPPARAMS" ]; then
  "$FF" -y -hide_banner -loglevel error -i "$CUT" -vf "crop=$CROPPARAMS,format=rgba" -frames:v 1 "$SC/cut.png"
else
  "$FF" -y -hide_banner -loglevel error -i "$CUT" -vf "format=rgba" -frames:v 1 "$SC/cut.png"
fi

"$FF" -y -hide_banner -loglevel error -f lavfi -i "color=c=0xF2EFEA:s=600x750" -frames:v 1 "$BASEDIR/bg1.png"
"$FF" -y -hide_banner -loglevel error -f lavfi -i "color=c=0xF7E6E9:s=600x750" -frames:v 1 "$BASEDIR/bg2.png"
"$FF" -y -hide_banner -loglevel error -f lavfi -i "color=c=0xF5EFE2:s=600x750" -frames:v 1 "$BASEDIR/bg3.png"

make_scene() {
  local idx=$1 w=$2 h=$3 x=$4 y=$5
  "$FF" -y -hide_banner -loglevel error -i "$BASEDIR/bg$idx.png" -i "$SC/cut.png" -filter_complex "[1:v]scale=$w:$h,format=rgba,split=2[c][s];[s]colorchannelmixer=rr=0:gg=0:bb=0:aa=0.30,gblur=8[sh];[0:v][sh]overlay=$((x+8)):$((y+12))[tmp];[tmp][c]overlay=$x:$y" -frames:v 1 "$SC/s$idx.png"
}
make_scene 1 560 560 20 95
make_scene 2 470 470 65 140
make_scene 3 380 380 110 185

for n in 1 2 3; do
  "$FF" -y -hide_banner -loglevel error -i "$SC/s$n.png" -filter_complex "[0:v]split=2[bg][fg];[bg]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,gblur=20,eq=brightness=-0.10[bgs];[bgs][fg]overlay=60:260" -frames:v 1 "$SC/full$n.png"
done

"$FF" -y -hide_banner -loglevel error -f lavfi -i "color=c=black@0.35:s=720x150,format=rgba,gblur=24" -frames:v 1 "$SC/bar.png"

for n in 1 2 3; do
  case $n in
    1) ZP="zoompan=z='1.12':x=(iw-iw/zoom)*(0.5-0.5*cos(PI*on/84)):y=(ih-ih/zoom)/2:d=84:s=720x1280:fps=30";;
    2) ZP="zoompan=z='1.12':x=(iw-iw/zoom)*(0.5+0.5*cos(PI*on/84)):y=(ih-ih/zoom)/2:d=84:s=720x1280:fps=30";;
    3) ZP="zoompan=z='1.12':x=(iw-iw/zoom)/2:y=(ih-ih/zoom)*(0.5-0.5*cos(PI*on/84)):d=84:s=720x1280:fps=30";;
  esac
  "$FF" -y -hide_banner -loglevel error -loop 1 -framerate 1 -t 1 -i "$SC/full$n.png" -loop 1 -framerate 30 -t 2.8 -i "$SC/bar.png" -filter_complex "[0:v]$ZP[vz];[1:v]format=rgba[bar];[vz][bar]overlay=0:1030,drawtext=fontfile=$FONT:text=$CAP:fontcolor=white:fontsize=46:shadowx=2:shadowy=2:shadowcolor=black@0.6:x=(w-text_w)/2:y=1088,drawtext=fontfile=$FONT:text=AI生成:fontcolor=white@0.65:fontsize=20:x=20:y=1210,fps=30[v]" -map "[v]" -t 2.8 -r 30 -an -c:v libx264 -preset veryfast -crf 20 -pix_fmt yuv420p "$OUT/clip$n.mp4"
done

"$FF" -y -hide_banner -loglevel error -i "$OUT/clip1.mp4" -i "$OUT/clip2.mp4" -i "$OUT/clip3.mp4" -filter_complex "[0:v][1:v]xfade=transition=fade:duration=0.5:offset=2.3[v01];[v01][2:v]xfade=transition=fade:duration=0.5:offset=4.6[v]" -map "[v]" -r 30 -c:v libx264 -preset veryfast -crf 20 -pix_fmt yuv420p -an "$OUT/silent.mp4"

"$FF" -y -hide_banner -loglevel error -i "$OUT/silent.mp4" -ss 10 -i "E:/ecom_tools/mpt/.venv/Lib/site-packages/app/_assets/resource/songs/output000.mp3" -filter_complex "[1:a]atrim=duration=7.6,afade=t=in:st=0:d=0.4,afade=t=out:st=7.0:d=0.6,loudnorm=I=-14:TP=-1.5:LRA=11,volume=0.8[a]" -map 0:v -map "[a]" -c:v copy -c:a aac -b:a 128k -shortest -movflags +faststart "$OUT/${CAP}_展示_$(date +%Y%m%d).mp4"

for t in 1 3.5 6; do
  "$FF" -y -hide_banner -loglevel error -ss $t -i "$OUT/${CAP}_展示_$(date +%Y%m%d).mp4" -frames:v 1 -vf scale=240:426 "$OUT/q$t.png"
done
"$FF" -y -hide_banner -loglevel error -i "$OUT/q1.png" -i "$OUT/q3.5.png" -i "$OUT/q6.png" -filter_complex "[0:v][1:v][2:v]hstack=inputs=3" -frames:v 1 "$OUT/qall.png"

echo "=== QA ==="
"$FF" -hide_banner -i "$OUT/${CAP}_展示_$(date +%Y%m%d).mp4" -vf "blackdetect=d=0.1:pix_th=0.10,freezedetect=n=-60dB:d=0.5" -an -f null - 2>&1 | grep -iE "black_start|freeze_start" || echo "无黑帧/冻结帧"
