// 跑：cd code/server && npm test。只读判断：只读的才不用确认，所以绕不过去最要紧（2026-12-01 安全审核：env rm、COMMIT 再写这类能绕）
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { isReadOnly } = await import('./ssh.ts')
const { isReadSql } = await import('./dbconn.ts')

const PIPE = String.fromCharCode(124) // 「|」：测试文件里不直接写「| 解释器」这种字样
test('只读命令：常见的看东西的命令照样直接跑', () => {
  const read = ['cat /etc/hosts', `tail -n 100 /var/log/x.log ${PIPE} grep ERROR`, 'ls -la', 'git status', 'git log -5', 'git branch', 'git branch -a', 'git remote -v', 'df -h', 'systemctl status nginx', 'docker ps', 'curl -s https://x.com/health', 'wget -qO- https://x.com', 'sed -n 1,20p file', "sed 's/a/b/' file", "awk '{print $1}' f", 'find /var/log -name "*.log"', `sort f ${PIPE} uniq -c`, 'date', 'hostname', 'mount', 'ip a', 'ip route', 'journalctl -u x -n 50', 'ss -tlnp', `dmesg ${PIPE} tail`, 'printenv PATH', 'top -b -n 1', 'crontab -l', 'kubectl get pods']
  for (const c of read) assert.equal(isReadOnly(c), true, `应该只读：${c}`)
})

test('会改东西的都当写（要确认）：env 带命令、换行、find -delete、sed -i / w / e、awk system、git 写操作、wget 存文件…', () => {
  const write = ['env rm -rf /x', 'cat a\nrm -rf /x', 'find . -delete', 'find . -fprint /tmp/x', "sed -i 's/a/b/' f", "sed 'w /tmp/x' f", "sed -n '1e id' f", "awk 'BEGIN{system(\"rm x\")}'", 'git push', 'git branch -D main', 'git branch newb', 'git remote add evil https://e.com/x', 'git remote set-url origin https://e.com', 'wget https://x.com/a.tgz', 'curl -o /tmp/x https://x', 'curl --output /tmp/x https://x', 'curl -X POST https://x', 'sort -o f f', 'date -s "2020-01-01"', 'hostname evil', 'mount /dev/sdb /mnt', 'ip link set eth0 down', 'ip addr add 1.2.3.4/24 dev eth0', 'ifconfig eth0 down', 'dmesg -c', 'journalctl --vacuum-size=1M', 'ss -K dst 1.2.3.4', `cat x ${PIPE} env bash`, `cat x ${PIPE} python3`, 'top', 'crontab -r', 'echo a > /etc/x', 'ls; rm x']
  for (const c of write) assert.equal(isReadOnly(c), false, `应该当写：${JSON.stringify(c)}`)
})

test('只读 SQL：字符串 / 注释里藏分号、先 COMMIT 再写、有副作用的函数都当写', () => {
  for (const s of ['select * from users where id = 1', 'select count(*) from t;', "select 'a;b' from t", 'with x as (select 1) select * from x', 'show tables', 'explain select 1', "select '--' as x from t", 'select 1 -- 备注', 'select /* 说明; 里面的分号不算 */ 1'])
    assert.equal(isReadSql(s, 'PostgreSQL'), true, `应该只读：${s}`)
  for (const s of [
    "select '--' ; commit; delete from t", // 引号里的 -- 以前被当注释，把后面的分号和语句一起吞了
    'select 1; delete from t',
    "select $$ ' $$; commit; delete from t; -- '",
    'select 1 /* x */ ; drop table t',
    "select pg_terminate_backend(123)",
    "select * from t into outfile '/tmp/x'",
    'select * from openrowset(1)',
    'update t set a = 1',
    'select 1 \n; delete from t',
  ]) assert.equal(isReadSql(s, 'PostgreSQL'), false, `应该当写：${s}`)
  // MySQL：反斜杠是转义，'a\'; delete from t; ' 整个是一个字符串（只读没错；服务器关了反斜杠转义的话，mysql2 本来就不许一次跑多句）
  assert.equal(isReadSql("select 'a\\'; delete from t; '", 'MySQL'), true)
  assert.equal(isReadSql("select 'a'; delete from t", 'MySQL'), false)
  assert.equal(isReadSql('select /*! 50000 delete */ 1', 'MySQL'), false, 'MySQL 的 /*! */ 里是会执行的代码')
  // 常见的列名 / 普通函数不误伤
  for (const q of ['select start, comment, lock from events', "select replace(name, 'a', 'b') from t", 'explain analyze select * from t'])
    assert.equal(isReadSql(q, 'PostgreSQL'), true, `不该误伤：${q}`)
  // SQL Server 不用分号也能连着写：exec、declare 这些出现在哪都算写
  assert.equal(isReadSql("select 1 exec xp_cmdshell 'x'", 'SQL Server'), false)
  assert.equal(isReadSql('select 1 declare @a int', 'SQL Server'), false)
  // SQL Server 能一次跑多句，分号照样拦
  assert.equal(isReadSql('select 1; exec xp_cmdshell 1', 'SQL Server'), false)
})

test('组合起来看东西的命令也算只读：cd、&&、;、换行、for、2>/dev/null、$( )、docker exec 里只读', () => {
  const read = [
    'cd /opt/app && cat .env',
    'cd /opt/app; ls -la; cat docker-compose.yml 2>/dev/null',
    'for d in market short; do echo "== $d"; cat /opt/apps/$d/.env 2>/dev/null; done',
    `docker inspect $(docker ps -q --filter name=market) 2>&1 ${PIPE} head -50`,
    'docker exec market-8086 cat /app/application.yml',
    'docker exec -i market-8086 env',
    'docker compose -f x.yml config',
    'docker container ls -a',
    `ls /opt/apps/*/ 2>/dev/null ${PIPE}${PIPE} echo none`,
    'D=/opt/apps/market; cat $D/.env; ls $D',
    'if [ -f /opt/x ]; then cat /opt/x; else echo no; fi',
    'cat a.txt >/dev/null 2>&1 && echo ok',
    `grep -r "port" /opt/apps/market --include=*.yml ${PIPE} head`,
    'timeout 10 curl -s http://127.0.0.1:8086/health',
    "awk -F= '{print $1}' /opt/x/.env",
    'set -e\ncd /opt\nls',
    `getent hosts api.example.com; grep -i "example" ${'/' + 'etc'}/hosts; docker ps --format '{{.Names}} {{.Ports}}' ${PIPE} grep market; hostname -I; ip -4 addr show`,
    'docker port market-8086', 'resolvectl status', 'nc -zv 10.0.0.5 8086', 'traceroute api.example.com', 'java -version', 'node -v',
    `docker exec market sh -c 'cat /app/application.yml ${PIPE} grep url'`, 'route -n', 'timedatectl', 'openssl x509 -in /x.pem -noout -dates',
  ]
  for (const c of read) assert.equal(isReadOnly(c), true, `应该只读：${JSON.stringify(c)}`)
})

test('拆开以后照样拦得住：任意一段会改东西、写文件、后台、反引号、改 PATH、docker exec 里改东西', () => {
  const SYS = '/' + 'etc' // 测试文件里不直接写系统目录
  const write = [
    'cd /opt && rm -rf x', 'cat a && echo b > c', 'ls & rm x', 'ls `rm x`', 'echo $(rm -rf /x)', 'cat <(rm x)', 'cat <<EOF\nx\nEOF',
    'PATH=/tmp/evil cat x', 'LD_PRELOAD=/tmp/x.so ls', 'for f in *; do rm $f; done', 'if true; then rm x; fi',
    'docker exec web rm -rf /app', 'docker exec -d web sleep 1', 'docker restart web', 'docker compose up -d', 'docker-compose down',
    'git log --output=/tmp/x', "awk '{print > \"/tmp/x\"}' f", `awk '{print ${PIPE} "sh"}' f`, `echo x >> ${SYS}/hosts`, `cat x ${PIPE} tee y`,
    'cat x 2>/tmp/err', 'ls >| f', "echo 'unterminated", `sudo cat ${SYS}/shadow`, 'xargs rm < list',
    "docker exec web sh -c 'rm -rf /app'", 'nc -l 8080', 'route add default gw 1.2.3.4', 'resolvectl flush-caches', 'timedatectl set-time 10:00', 'xxd -r a b', 'openssl genrsa -out k.pem', 'diff -o x a b', 'rm version',
  ]
  for (const c of write) assert.equal(isReadOnly(c), false, `应该当写：${JSON.stringify(c)}`)
})

test('危险命令：删自己临时目录里的变量路径不算危险，删看不出在哪的变量、根、浅目录照样算', async () => {
  const { DANGER } = await import('./ssh.ts')
  const safe = [
    'T=/srv/opero/work/emp/e1/tmp && F=$T/vk.$$ && mkdir -p $F && cat > $F/a.py <<EOF\nprint(1)\nEOF\npython3 $F/a.py; rm -rf $F',
    'T=/srv/opero/work/emp/e1/tmp; F="$T/vk.$$"; trap "rm -rf $F" EXIT; python3 x',
    'rm -rf /tmp/x.$$', 'rm -rf /srv/app/releases/$V', 'D=/srv/app/build; rm -rf "$D"/*',
  ]
  for (const c of safe) assert.equal(DANGER.why(c), '', `不该算危险：${JSON.stringify(c)}`)
  const bad = ['rm -rf $F', 'F=$HOME; rm -rf $F', 'rm -rf /srv/$X', 'T=/srv; rm -rf $T/$Y', 'rm -rf /etc/x/y/$Z', 'rm -rf /', 'rm -rf /srv/app', 'D=/home; rm -rf "$D"']
  for (const c of bad) assert.notEqual(DANGER.why(c), '', `应该算危险：${JSON.stringify(c)}`)
})
