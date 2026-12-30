"""A selected local source, one implementation and a separately signed offline review."""
import argparse
from hashlib import sha256
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import runpy
import subprocess
import tempfile
import threading

role = runpy.run_path(str(Path(__file__).with_name('team_work_role.py')))
deny = runpy.run_path(str(Path(__file__).with_name('team_work_executor.py')))['refuse']


def run(binary, decision):
    with tempfile.TemporaryDirectory(prefix="followup-") as folder, ThreadingHTTPServer(
        ("127.0.0.1", 0), role["Provider"]
    ) as model:
        base = Path(folder)
        role["configure"](base, model.server_port)
        workspace = base / 'workspace'
        isolated = {"PATH": "/usr/bin:/bin", "HOME": str(base / 'home'), "GIT_CONFIG_NOSYSTEM": "1"}

        def command(*args):
            return subprocess.check_output(args, env=isolated, timeout=12, cwd=workspace, stderr=subprocess.DEVNULL)

        def git(*args):
            return command('/usr/bin/git', '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture',
                           '-c', 'user.email=test@example.invalid', *args).decode().strip()

        def identity(name):
            key = base / (name + '.pem')
            command('openssl', 'genpkey', '-algorithm', 'Ed25519', '-out', key)
            der = command('openssl', 'pkey', '-in', key, '-pubout', '-outform', 'DER')
            return dict(id=name, publicKey=der[-32:].hex())

        def sign(challenge, decision, signer='reviewer'):
            path = base / 'review.txt'
            path.write_bytes((challenge+'\n'+decision).encode())
            return command('openssl', 'pkeyutl', '-sign', '-rawin', '-inkey', base / (signer+'.pem'), '-in', path).hex()

        enrolled = identity('reviewer')
        alternate = identity('author')
        git('init', '-b', 'main')
        source = workspace / 'login.ts'
        source.write_text('export function retry(){\n  return false;\n}\n')
        git('add', 'login.ts')
        git('commit', '-m', 'baseline')
        base_commit = git('rev-parse', 'HEAD')
        model.requests = []
        service = threading.Thread(target=model.serve_forever, args=(.05,))
        service.start()
        try:
            with role["app_server"](binary, base, feedback=enrolled) as client:
                owner, first, second = (role["binding"](client, k) for k in ("root","z-urgent","m-normal"))
                nodes = [dict(nodeId=name, workId=item['workId'], sourceThreadId=item['threadId'], dependsOn=[])
                         for name,item in [('alpha', first), ('beta', second)]]
                parent = client.call('team/plan/save', **owner, nodes=nodes, title='Source',requestId='origin')['graph']
                key = 'feedback-'+sha256(json.dumps([parent['graphId'],'login'],separators=(',',':')).encode()).hexdigest()
                spec = dict(issue='login', sources=['F01','F02'], sourceDigest=sha256(b'approved fixture').hexdigest(),
                            grade='P1', implement='alpha', review='beta', path='login.ts', line=2,
                            fileDigest=sha256(source.read_bytes()).hexdigest())
                address = dict(**owner,graphId=parent['graphId'],graphRevision=1,requestId=key)
                for changes in [dict(line=0),dict(line=4),dict(path='../login.ts'),dict(review='alpha'),
                                dict(code='injected'),dict(fileDigest='e'*64),dict(grade='P8'),dict(sources=['F01','F01'])]:
                    deny(client,'team/feedback/assign',**address,spec={**spec,**changes})
                saved = client.call('team/feedback/assign',**address,spec=spec)
                assert saved==client.call('team/feedback/assign',**address,spec=spec)
                deny(client,'team/feedback/assign',**address,spec={**spec,'grade':'P2'})
                assert len(client.call('team/list',**owner)['graphs'])==2
                draft=saved['graph']
                assert [n['dependsOn'] for n in draft['nodes']]==[[],['implement']]
                assert draft['nodes'][0]['priority']=='high'
                ref=dict(**owner,graphId=draft['graphId'])
                def inspect(c):
                    return c.call('team/feedback/read',**ref)['feedback']
                initial=inspect(client)
                assert initial['record']['assignment']['base']==base_commit and not initial.get('challenge')
                before=len(model.requests)
                client.call('team/start',**ref,graphRevision=1,requestId='begin')
                ready=role["wait_for"](lambda:client.call("team/read",**ref)["graph"],
                    lambda g:g["state"]=="waiting_review",20)
                assert len(model.requests)==before+2
                result=dict(**ref,graphRevision=ready['graphRevision'],resultId=ready['resultId'])
                deny(client,'team/review/record',**result,action='approve',requestId='self')
                old=inspect(client)
                source.write_text('export function retry(){\n  return true;\n}\n')
                assert not inspect(client)['current']
                git('commit','-am','correction')
                view=inspect(client)
                assert view['current'] and view['head']!=old['head']
                payload=json.loads(view['challenge'])
                assert len(payload['attempts'])==2 and payload['assignment']['spec']==spec
                assert 'return true' not in view['challenge']
                review=dict(**result,requestId='sign',head=view['head'],decision=decision)
                for bad in [sign(old['challenge'],decision),sign(view['challenge'],decision,'author'),
                            sign(view['challenge'],'return' if decision=='approve' else 'approve')]:
                    deny(client,'team/feedback/review',**review,signature=bad)
                proof=sign(view['challenge'],decision)
                receipt=client.call('team/feedback/review',**review,signature=proof)
                assert receipt['graph']['state']==('completed' if decision=='approve' else 'stopped')
                assert client.call('team/feedback/review',**review,signature=proof)==receipt
                assert inspect(client)['record']['receipt']['decision']==decision
            with role['app_server'](binary,base,feedback=alternate) as other:
                other.call('thread/resume',threadId=owner['threadId'])
                deny(other,'team/feedback/read',**ref)
            with role['app_server'](binary,base,feedback=enrolled) as fresh:
                fresh.call('thread/resume',threadId=owner['threadId'])
                reopened=inspect(fresh)
                assert reopened['current'] and reopened['record']['receipt']['signature']==proof
                assert len(fresh.call('team/list',**owner)['graphs'])==2
                source.write_text('updated again')
                assert not inspect(fresh)['current']
                assert len(model.requests)==before+2
            print(json.dumps(dict(synthetic=True, followed=1, reports=2, staleSignaturesAccepted=0,
                                  reopened=True, decision=decision, automaticSends=0, training=0)))
        finally:
            model.shutdown()
            service.join()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('binary', type=Path)
    parser.add_argument('--return-for-changes', action='store_true')
    flags=parser.parse_args()
    run(flags.binary.resolve(strict=True),'return' if flags.return_for_changes else 'approve')
