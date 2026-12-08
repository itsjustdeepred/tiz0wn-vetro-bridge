curl -s http://10.0.30.2:9876/httpd.js -o /opt/usr/share/tvroot/httpd.js
grep -q httpd /opt/usr/share/tvroot/boot || echo 'node < /opt/usr/share/tvroot/httpd.js &' >> /opt/usr/share/tvroot/boot
node < /opt/usr/share/tvroot/httpd.js &
